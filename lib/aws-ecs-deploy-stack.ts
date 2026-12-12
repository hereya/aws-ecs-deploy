import * as crypto from "crypto";
import * as cdk from "aws-cdk-lib";
import { SecretValue } from "aws-cdk-lib";
import * as acm from "aws-cdk-lib/aws-certificatemanager";
import { SubnetType, Vpc } from "aws-cdk-lib/aws-ec2";
import * as assets from "aws-cdk-lib/aws-ecr-assets";
import * as ecs from "aws-cdk-lib/aws-ecs";
import * as ecsp from "aws-cdk-lib/aws-ecs-patterns";
import * as elbv2 from "aws-cdk-lib/aws-elasticloadbalancingv2";
import * as route53 from "aws-cdk-lib/aws-route53";
import * as targets from "aws-cdk-lib/aws-route53-targets";
import { Construct } from "constructs";
import * as secrets from "aws-cdk-lib/aws-secretsmanager";
import * as iam from "aws-cdk-lib/aws-iam";
import * as ssm from "aws-cdk-lib/aws-ssm";
import * as lambda from "aws-cdk-lib/aws-lambda";
import * as logs from "aws-cdk-lib/aws-logs";

export class AwsEcsDeployStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const vpcId: string | undefined = process.env["vpcId"];
    const healthCheckPath: string = process.env["healthCheckPath"] ?? "/";
    // Optional target-group health-check tuning. Left unset keeps AWS defaults
    // (interval 30s, timeout 5s, healthy/unhealthy threshold 5/2), which make a
    // fresh task take ~150s (30s × 5) to be marked healthy and so dominate the
    // rolling-deploy time. Lower them to reach steady-state faster.
    const healthCheckInterval: number | undefined = process.env[
      "healthCheckInterval"
    ]
      ? parseInt(process.env["healthCheckInterval"], 10)
      : undefined;
    const healthCheckTimeout: number | undefined = process.env[
      "healthCheckTimeout"
    ]
      ? parseInt(process.env["healthCheckTimeout"], 10)
      : undefined;
    const healthyThresholdCount: number | undefined = process.env[
      "healthyThresholdCount"
    ]
      ? parseInt(process.env["healthyThresholdCount"], 10)
      : undefined;
    const unhealthyThresholdCount: number | undefined = process.env[
      "unhealthyThresholdCount"
    ]
      ? parseInt(process.env["unhealthyThresholdCount"], 10)
      : undefined;
    // Optional ECS health-check grace period (seconds). Must comfortably exceed
    // container boot + first-healthy time, otherwise ECS deems a still-booting
    // task unhealthy and launches a replacement (churn) mid-deploy.
    const healthCheckGracePeriod: number | undefined = process.env[
      "healthCheckGracePeriod"
    ]
      ? parseInt(process.env["healthCheckGracePeriod"], 10)
      : undefined;
    const cpu: number | undefined = process.env["cpu"]
      ? parseInt(process.env["cpu"])
      : undefined;
    const memoryMiB: number | undefined = process.env["memoryMiB"]
      ? parseInt(process.env["memoryMiB"])
      : undefined;
    const desiredCount: number | undefined = process.env["desiredCount"]
      ? parseInt(process.env["desiredCount"])
      : undefined;
    const allDomains = parseDomains(process.env["customDomain"]);
    const primaryDomain: string | undefined = allDomains[0];
    const additionalDomains: string[] = allDomains.slice(1);
    // An already-issued certificate to use INSTEAD of provisioning one here.
    // Required when no domain we serve lives in a Route 53 zone of this
    // account (e.g. the whole deployment is on a customer-owned domain):
    // DNS validation can only be automated inside a zone we control.
    const customDomainCertificateArn: string | undefined =
      process.env["customDomainCertificateArn"];
    // Extra certificates attached to the HTTPS listener (SNI). This is how a
    // customer-owned domain is served alongside ours without re-issuing our
    // own certificate: the customer validates a certificate for their domain,
    // its ARN goes here, and they point the domain at the load balancer.
    const additionalCertificateArns = parseDomains(
      process.env["additionalCertificateArns"]
    );
    // The zone is auto-detected from the primary domain ONLY when we are
    // issuing the certificate ourselves. With a supplied certificate the
    // primary domain may well be one we do not host, and guessing its zone
    // would send `HostedZone.fromLookup` after a zone this account does not
    // own - which fails the whole deploy. Then, a zone must be explicit.
    const customDomainZone: string | undefined = customDomainCertificateArn
      ? process.env["customDomainZone"]
      : process.env["customDomainZone"] ?? extractDomainZone(primaryDomain);
    const env = JSON.parse(process.env["hereyaProjectEnv"] ?? ("{}" as string));
    const hereyaProjectRootDir: string = process.env[
      "hereyaProjectRootDir"
    ] as string;
    if (!hereyaProjectRootDir) {
      throw new Error("hereyaProjectRootDir context variable is required");
    }

    // « privateTasks » (opt-in): run the tasks in the VPC's PRIVATE subnets
    // (routed to a NAT gateway) without a public IP, so every outbound call
    // leaves through the NAT's fixed Elastic IP — needed by partner APIs that
    // whitelist source IPs. The load balancer stays public. Default (unset /
    // anything but "true") keeps the historical behaviour: public subnets +
    // a public IP per task.
    const privateTasks = process.env["privateTasks"] === "true";

    // Look up the VPC using the parameter value
    const vpc = vpcId
      ? Vpc.fromLookup(this, "MyVpc", {
          vpcId,
        })
      : Vpc.fromLookup(this, "MyVpc", {
          isDefault: true,
        });

    const policyEnv = Object.fromEntries(
      Object.entries(env).filter(([key]) =>
        key.startsWith("IAM_POLICY_") || key.startsWith("iamPolicy")
      )
    );

    const nonPolicyEnv = Object.fromEntries(
      Object.entries(env).filter(([key]) => !key.startsWith("IAM_POLICY_") && !key.startsWith("iamPolicy"))
    );

    // Where `secret://` values are stored before being injected into the
    // container. "secretsmanager" (default, historical behaviour): one Secrets
    // Manager secret per value (billed per secret per month). "ssm": one SSM
    // Parameter Store SecureString per value (standard tier, encrypted with the
    // AWS-managed aws/ssm key: no monthly charge). CloudFormation cannot create
    // SecureString parameters, so they are written by a custom resource.
    const secretStore = (process.env["secretStore"] ?? "secretsmanager").trim();
    if (secretStore !== "secretsmanager" && secretStore !== "ssm") {
      throw new Error(
        `secretStore must be "secretsmanager" or "ssm" (got "${secretStore}")`
      );
    }
    const secretEntries = Object.entries(nonPolicyEnv)
      .filter(([, value]) => (value as string).startsWith("secret://"))
      .map(
        ([key, value]) =>
          [key, (value as string).split("secret://")[1]] as [string, string]
      );

    // SSM writer: a single function per stack, backing one custom resource per
    // value. Purpose-built (instead of AwsCustomResource, whose handler logs the
    // whole request — secret value included — to CloudWatch): it never logs a
    // value, and answers CloudFormation itself.
    const parameterArn = (name: string) =>
      cdk.Arn.format(
        { service: "ssm", resource: "parameter", resourceName: name.slice(1) },
        this
      );
    const secureParameterWriter =
      secretStore === "ssm" && secretEntries.length > 0
        ? new lambda.Function(this, "SecureParameterWriter", {
            runtime: lambda.Runtime.NODEJS_22_X,
            handler: "index.handler",
            timeout: cdk.Duration.minutes(1),
            code: lambda.Code.fromInline(SECURE_PARAMETER_WRITER_CODE),
            logGroup: new logs.LogGroup(this, "SecureParameterWriterLogs", {
              retention: logs.RetentionDays.ONE_WEEK,
              removalPolicy: cdk.RemovalPolicy.DESTROY,
            }),
            initialPolicy: [
              new iam.PolicyStatement({
                actions: ["ssm:PutParameter", "ssm:DeleteParameter"],
                resources: [parameterArn(`/hereya/${this.stackName}/*`)],
              }),
            ],
          })
        : undefined;

    const secretParameterWriters: Construct[] = [];
    const secretEnv: Record<string, ecs.Secret> = Object.fromEntries(
      secretEntries.map(([key, plainValue]) => {
        if (!secureParameterWriter) {
          const secret = new secrets.Secret(this, key, {
            secretName: `/${this.stackName}/${key}`,
            secretStringValue: SecretValue.unsafePlainText(plainValue),
          });
          return [key, ecs.Secret.fromSecretsManager(secret)];
        }

        // Under a fixed "/hereya/" root: SSM refuses names starting with
        // "/aws" or "/ssm", which a bare "/<stack>/" would hit for some stacks.
        const name = `/hereya/${this.stackName}/${key}`;
        const writer = new cdk.CustomResource(this, `${key}SecureParameter`, {
          serviceToken: secureParameterWriter.functionArn,
          resourceType: "Custom::SecureParameter",
          properties: { Name: name, Value: plainValue },
        });
        secretParameterWriters.push(writer);
        const parameter = ssm.StringParameter.fromSecureStringParameterAttributes(
          this,
          `${key}SecureParameterRef`,
          { parameterName: name }
        );
        return [key, ecs.Secret.fromSsmParameter(parameter)];
      })
    );
    const plainEnv = Object.fromEntries(
      Object.entries(nonPolicyEnv).filter(
        ([, value]) => !(value as string).startsWith("secret://")
      )
    );

    // Hash of all secret values. Included as a plain env var on the container
    // so that any change to a secret value forces a new task definition revision
    // and a new ECS deployment (otherwise ECS keeps the old values since the
    // secret ARN reference does not change).
    const secretValuesHash = crypto
      .createHash("sha256")
      .update(
        JSON.stringify(
          Object.entries(nonPolicyEnv)
            .filter(([, value]) => (value as string).startsWith("secret://"))
            .sort(([a], [b]) => a.localeCompare(b))
        )
      )
      .digest("hex")
      .slice(0, 16);

    const clusterName: string | undefined = process.env["clusterName"];

    const asset = new assets.DockerImageAsset(this, "MyDockerImage", {
      directory: hereyaProjectRootDir,
    });

    const cluster = new ecs.Cluster(this, "MyCluster", {
      ...(clusterName ? { clusterName } : {}),
      vpc,
    });

    const hostedZone =
      customDomainZone && primaryDomain
        ? route53.HostedZone.fromLookup(this, "HostedZone", {
            domainName: customDomainZone,
          })
        : undefined;

    // A domain only gets a Route 53 record if it belongs to the zone we looked
    // up. A customer-owned domain is served all the same (the listener routes
    // on the certificate, not on the host) - its DNS simply lives with the
    // customer, who aliases it to the load balancer.
    const inOurZone = (domain: string) =>
      !!customDomainZone &&
      (domain === customDomainZone || domain.endsWith(`.${customDomainZone}`));
    const primaryDomainIsOurs = !!primaryDomain && inOurZone(primaryDomain);

    // Issuing here validates EVERY name through the single zone above. A name
    // from any other zone - a second domain of ours, or a customer's - would
    // have its validation records written where they prove nothing: ACM never
    // issues, and the deploy HANGS before failing. Refuse it at synth time
    // instead, with the way out in the message.
    if (!customDomainCertificateArn && primaryDomain) {
      const outOfZone = allDomains.filter((d) => !inOurZone(d));
      if (outOfZone.length > 0) {
        throw new Error(
          `${outOfZone.join(", ")} is outside the hosted zone ${customDomainZone}: ` +
            `supply customDomainCertificateArn (one certificate covering every domain, ` +
            `validated by their owners), or additionalCertificateArns to attach a ` +
            `separate certificate for that domain to the listener`
        );
      }
    }

    const certificate = customDomainCertificateArn
      ? acm.Certificate.fromCertificateArn(
          this,
          "Certificate",
          customDomainCertificateArn
        )
      : hostedZone && primaryDomain
      ? new acm.Certificate(this, "Certificate", {
          domainName: primaryDomain,
          subjectAlternativeNames:
            additionalDomains.length > 0 ? additionalDomains : undefined,
          validation: acm.CertificateValidation.fromDns(hostedZone),
        })
      : undefined;

    const service = new ecsp.ApplicationLoadBalancedFargateService(
      this,
      "MyWebServer",
      {
        cluster,
        desiredCount,
        assignPublicIp: !privateTasks,
        ...(privateTasks
          ? { taskSubnets: { subnetType: SubnetType.PRIVATE_WITH_EGRESS } }
          : {}),
        memoryLimitMiB: memoryMiB ?? 1024,
        cpu: cpu ?? 512,
        taskImageOptions: {
          image: ecs.ContainerImage.fromDockerImageAsset(asset),
          containerPort: 8080,
          environment: {
            PORT: "8080",
            ...plainEnv,
            HEREYA_SECRET_VERSION: secretValuesHash,
          },
          secrets: secretEnv,
        },
        publicLoadBalancer: true,
        // Only let the pattern create the primary A-record when the primary
        // domain really is in our zone; otherwise the record would be written
        // into the wrong zone.
        domainName: primaryDomainIsOurs ? primaryDomain : undefined,
        domainZone: primaryDomainIsOurs ? hostedZone : undefined,
        certificate: certificate,
        redirectHTTP: !!certificate,
        deploymentController: {
          type: ecs.DeploymentControllerType.ECS,
        },
        minHealthyPercent: 50,
        maxHealthyPercent: 200,
        ...(healthCheckGracePeriod !== undefined
          ? {
              healthCheckGracePeriod:
                cdk.Duration.seconds(healthCheckGracePeriod),
            }
          : {}),
      }
    );

    // The parameters must exist before a task using them can start.
    secretParameterWriters.forEach((writer) =>
      service.taskDefinition.node.addDependency(writer)
    );

    // Optionally raise the ALB idle timeout (default 60s) so slow/large uploads
    // over poor connections aren't cut mid-request. Set `albIdleTimeout`
    // (seconds) to override; left unset keeps the AWS default.
    const albIdleTimeout = process.env["albIdleTimeout"];
    if (albIdleTimeout) {
      service.loadBalancer.setAttribute(
        "idle_timeout.timeout_seconds",
        String(parseInt(albIdleTimeout, 10))
      );
    }

    Object.entries(policyEnv).forEach(([, value]) => {
      const policy = JSON.parse(value as string);
      for (const statement of policy.Statement) {
        service.taskDefinition.taskRole.addToPrincipalPolicy(
          iam.PolicyStatement.fromJson(statement)
        );
      }
    });

    service.targetGroup.configureHealthCheck({
      path: healthCheckPath,
      ...(healthCheckInterval !== undefined
        ? { interval: cdk.Duration.seconds(healthCheckInterval) }
        : {}),
      ...(healthCheckTimeout !== undefined
        ? { timeout: cdk.Duration.seconds(healthCheckTimeout) }
        : {}),
      ...(healthyThresholdCount !== undefined
        ? { healthyThresholdCount }
        : {}),
      ...(unhealthyThresholdCount !== undefined
        ? { unhealthyThresholdCount }
        : {}),
    });

    // Optionally shorten the target group deregistration delay (connection
    // draining). AWS default is 300s, which dominates rolling-deploy time:
    // ECS waits the full drain of old tasks before the service is "stable".
    // Set `deregistrationDelay` (seconds) to override; left unset keeps the
    // AWS default. Keep it comfortably above the longest expected request so
    // in-flight requests still finish during a deploy.
    const deregistrationDelay = process.env["deregistrationDelay"];
    if (deregistrationDelay) {
      service.targetGroup.setAttribute(
        "deregistration_delay.timeout_seconds",
        String(parseInt(deregistrationDelay, 10))
      );
    }

    // Certificates for domains we do not own are attached to the existing
    // HTTPS listener, which serves them by SNI. This replaces the manual
    // `aws elbv2 add-listener-certificates` step that used to be required for
    // every customer domain.
    if (additionalCertificateArns.length > 0) {
      if (!certificate) {
        throw new Error(
          "additionalCertificateArns requires HTTPS: set customDomain (+ a zone) or customDomainCertificateArn"
        );
      }
      service.listener.addCertificates("AdditionalCertificates", [
        ...additionalCertificateArns.map((arn) =>
          elbv2.ListenerCertificate.fromArn(arn)
        ),
      ]);
    }

    if (hostedZone && additionalDomains.length > 0) {
      // NOTE: the construct id keeps the domain's ORIGINAL index, so adding a
      // customer domain to the list never renumbers - and so never replaces -
      // the records of the domains already deployed.
      additionalDomains.forEach((domain, index) => {
        if (!inOurZone(domain)) {
          return;
        }
        new route53.ARecord(this, `AdditionalDNS${index}`, {
          zone: hostedZone,
          recordName: domain,
          target: route53.RecordTarget.fromAlias(
            new targets.LoadBalancerTarget(service.loadBalancer)
          ),
        });
      });
    }

    new cdk.CfnOutput(this, "ServiceUrl", {
      value:
        primaryDomain && certificate
          ? `https://${primaryDomain}`
          : `http://${service.loadBalancer.loadBalancerDnsName}`,
    });

    if (additionalDomains.length > 0 && certificate) {
      new cdk.CfnOutput(this, "AdditionalServiceUrls", {
        value: additionalDomains.map((d) => `https://${d}`).join(","),
      });
    }

    // The value a customer needs in order to point their own domain here.
    // Always emitted: without it, onboarding a domain we do not host means
    // digging the name out of the console.
    new cdk.CfnOutput(this, "LoadBalancerDnsName", {
      value: service.loadBalancer.loadBalancerDnsName,
    });
  }
}
function parseDomains(input: string | undefined): string[] {
  if (!input) return [];
  return input
    .split(",")
    .map((d) => d.trim())
    .filter((d) => d.length > 0);
}

function extractDomainZone(
  customDomain: string | undefined
): string | undefined {
  if (!customDomain) {
    return undefined;
  }

  const parts = customDomain.split(".");
  if (parts.length < 2) {
    throw new Error("Invalid domain name: " + customDomain);
  }

  if (parts.length === 2) {
    return customDomain;
  }

  return parts.slice(1).join(".");
}


// Inline handler of the SSM SecureString writer (Node.js 22, AWS SDK v3 is
// provided by the runtime). Logs only the request type, the parameter name and
// error names: never a value.
const SECURE_PARAMETER_WRITER_CODE = `
const { SSMClient, PutParameterCommand, DeleteParameterCommand } = require("@aws-sdk/client-ssm");
const https = require("https");
const ssm = new SSMClient({});

function respond(event, status, physicalId, reason) {
  const body = JSON.stringify({
    Status: status,
    Reason: reason || "",
    PhysicalResourceId: physicalId,
    StackId: event.StackId,
    RequestId: event.RequestId,
    LogicalResourceId: event.LogicalResourceId,
    NoEcho: true,
  });
  const url = new URL(event.ResponseURL);
  return new Promise((resolve) => {
    const req = https.request(
      {
        hostname: url.hostname,
        path: url.pathname + url.search,
        method: "PUT",
        headers: { "content-type": "", "content-length": Buffer.byteLength(body) },
      },
      (res) => { res.resume(); res.on("end", resolve); }
    );
    req.on("error", (e) => { console.log("respond failed: " + e.name); resolve(); });
    req.end(body);
  });
}

exports.handler = async (event) => {
  const name = event.ResourceProperties.Name;
  console.log(event.RequestType + " " + name);
  try {
    if (event.RequestType === "Delete") {
      try {
        await ssm.send(new DeleteParameterCommand({ Name: event.PhysicalResourceId }));
      } catch (e) {
        if (e.name !== "ParameterNotFound") throw e;
      }
      return await respond(event, "SUCCESS", event.PhysicalResourceId);
    }
    await ssm.send(new PutParameterCommand({
      Name: name,
      Value: event.ResourceProperties.Value,
      Type: "SecureString",
      Tier: "Standard",
      Overwrite: true,
    }));
    return await respond(event, "SUCCESS", name);
  } catch (e) {
    console.log(event.RequestType + " " + name + " failed: " + e.name);
    return await respond(event, "FAILED", event.PhysicalResourceId || name, e.name || "error");
  }
};
`;
