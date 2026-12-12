import * as path from "path";
import * as cdk from "aws-cdk-lib";
import { Template, Match } from "aws-cdk-lib/assertions";
import { AwsEcsDeployStack } from "../lib/aws-ecs-deploy-stack";

// A directory containing a Dockerfile is required because the stack builds a
// DockerImageAsset from `hereyaProjectRootDir`. The asset is only hashed (not
// built) during synth, so a minimal Dockerfile is enough.
const DOCKER_CONTEXT = path.join(__dirname, "fixtures", "docker-context");

const BASE_ENV: Record<string, string> = {
  hereyaProjectRootDir: DOCKER_CONTEXT,
  hereyaProjectEnv: "{}",
};

function synth(extraEnv: Record<string, string> = {}): Template {
  process.env = { ...process.env, ...BASE_ENV, ...extraEnv };
  const app = new cdk.App();
  const stack = new AwsEcsDeployStack(app, "TestStack", {
    env: { account: "123456789012", region: "eu-west-1" },
  });
  return Template.fromStack(stack);
}

describe("AwsEcsDeployStack deployment tuning", () => {
  const savedEnv = process.env;
  afterEach(() => {
    process.env = savedEnv;
  });

  test("sets target group deregistration delay when deregistrationDelay is provided", () => {
    const template = synth({ deregistrationDelay: "60" });
    template.hasResourceProperties("AWS::ElasticLoadBalancingV2::TargetGroup", {
      TargetGroupAttributes: Match.arrayWith([
        Match.objectLike({
          Key: "deregistration_delay.timeout_seconds",
          Value: "60",
        }),
      ]),
    });
  });

  test("does not override deregistration delay when unset (AWS default preserved)", () => {
    const template = synth();
    const targetGroups = template.findResources(
      "AWS::ElasticLoadBalancingV2::TargetGroup"
    );
    for (const tg of Object.values(targetGroups)) {
      const attrs = (tg.Properties?.TargetGroupAttributes ?? []) as Array<{
        Key: string;
      }>;
      expect(
        attrs.some((a) => a.Key === "deregistration_delay.timeout_seconds")
      ).toBe(false);
    }
  });

  test("tunes target group health check when knobs are provided", () => {
    const template = synth({
      healthCheckInterval: "15",
      healthCheckTimeout: "5",
      healthyThresholdCount: "2",
      unhealthyThresholdCount: "2",
    });
    template.hasResourceProperties("AWS::ElasticLoadBalancingV2::TargetGroup", {
      HealthCheckIntervalSeconds: 15,
      HealthCheckTimeoutSeconds: 5,
      HealthyThresholdCount: 2,
      UnhealthyThresholdCount: 2,
    });
  });

  test("does not set health check overrides when unset (AWS defaults preserved)", () => {
    const template = synth();
    const targetGroups = template.findResources(
      "AWS::ElasticLoadBalancingV2::TargetGroup"
    );
    for (const tg of Object.values(targetGroups)) {
      const props = tg.Properties ?? {};
      expect(props.HealthCheckIntervalSeconds).toBeUndefined();
      expect(props.HealthCheckTimeoutSeconds).toBeUndefined();
      expect(props.HealthyThresholdCount).toBeUndefined();
      expect(props.UnhealthyThresholdCount).toBeUndefined();
    }
  });

  test("sets ECS health check grace period when provided", () => {
    const template = synth({ healthCheckGracePeriod: "120" });
    template.hasResourceProperties("AWS::ECS::Service", {
      HealthCheckGracePeriodSeconds: 120,
    });
  });
});

const CERT_ARN =
  "arn:aws:acm:eu-west-1:123456789012:certificate/11111111-2222-3333-4444-555555555555";
const CUSTOMER_CERT_ARN =
  "arn:aws:acm:eu-west-1:123456789012:certificate/99999999-8888-7777-6666-555555555555";

describe("AwsEcsDeployStack custom domains", () => {
  const savedEnv = process.env;
  afterEach(() => {
    process.env = savedEnv;
  });

  test("issues one certificate covering every domain and records them all (unchanged behaviour)", () => {
    const template = synth({
      customDomain: "app.curanet.dev,api.curanet.dev",
    });
    template.hasResourceProperties("AWS::CertificateManager::Certificate", {
      DomainName: "app.curanet.dev",
      SubjectAlternativeNames: ["api.curanet.dev"],
    });
    const records = template.findResources("AWS::Route53::RecordSet");
    const names = Object.values(records).map((r) => r.Properties?.Name);
    expect(names).toEqual(
      expect.arrayContaining(["app.curanet.dev.", "api.curanet.dev."])
    );
  });

  // NOTE: this configuration also needs a supplied certificate. Issuing one here
  // would try to validate the customer's name in OUR zone and hang the deploy,
  // which is refused at synth time (see the out-of-zone suite below).
  test("a domain outside our zone is served but gets NO record in our zone", () => {
    const template = synth({
      customDomain: "app.curanet.dev,app.royalonyx.com",
      customDomainZone: "curanet.dev",
      customDomainCertificateArn:
        "arn:aws:acm:eu-west-1:123456789012:certificate/11111111-2222-3333-4444-555555555555",
    });
    const records = template.findResources("AWS::Route53::RecordSet");
    const names = Object.values(records).map((r) => r.Properties?.Name);
    expect(names).toEqual(expect.arrayContaining(["app.curanet.dev."]));
    expect(names).not.toEqual(
      expect.arrayContaining(["app.royalonyx.com."])
    );
  });

  test("attaches customer certificates to the HTTPS listener (no manual step)", () => {
    const template = synth({
      customDomain: "app.curanet.dev",
      additionalCertificateArns: CUSTOMER_CERT_ARN,
    });
    template.hasResourceProperties(
      "AWS::ElasticLoadBalancingV2::ListenerCertificate",
      {
        Certificates: [{ CertificateArn: CUSTOMER_CERT_ARN }],
      }
    );
  });

  test("no listener certificate resource when none is configured", () => {
    const template = synth({ customDomain: "app.curanet.dev" });
    expect(
      Object.keys(
        template.findResources(
          "AWS::ElasticLoadBalancingV2::ListenerCertificate"
        )
      )
    ).toHaveLength(0);
  });

  test("a supplied certificate is used as-is, and no zone is looked up for a domain we do not host", () => {
    const template = synth({
      customDomain: "app.royalonyx.com",
      customDomainCertificateArn: CERT_ARN,
    });
    expect(
      Object.keys(
        template.findResources("AWS::CertificateManager::Certificate")
      )
    ).toHaveLength(0);
    expect(
      Object.keys(template.findResources("AWS::Route53::RecordSet"))
    ).toHaveLength(0);
    template.hasResourceProperties(
      "AWS::ElasticLoadBalancingV2::Listener",
      {
        Certificates: [{ CertificateArn: CERT_ARN }],
        Port: 443,
      }
    );
  });

  test("customer certificates without HTTPS are refused rather than silently ignored", () => {
    expect(() => synth({ additionalCertificateArns: CUSTOMER_CERT_ARN })).toThrow(
      /requires HTTPS/
    );
  });

  test("always publishes the load balancer DNS name a customer must point at", () => {
    const template = synth({ customDomain: "app.curanet.dev" });
    const outputs = template.findOutputs("*");
    expect(Object.keys(outputs)).toEqual(
      expect.arrayContaining(["LoadBalancerDnsName"])
    );
  });
});

describe("AwsEcsDeployStack out-of-zone domains", () => {
  const savedEnv = process.env;
  afterEach(() => {
    process.env = savedEnv;
  });

  test("a domain from another zone is refused at synth instead of hanging the deploy", () => {
    expect(() =>
      synth({ customDomain: "app.curanet.dev,app.plateforme.com" })
    ).toThrow(/app\.plateforme\.com is outside the hosted zone curanet\.dev/);
  });

  test("the refusal names both ways out", () => {
    expect(() =>
      synth({ customDomain: "app.curanet.dev,app.plateforme.com" })
    ).toThrow(/customDomainCertificateArn[\s\S]*additionalCertificateArns/);
  });

  test("a supplied certificate lifts the restriction", () => {
    const template = synth({
      customDomain: "app.curanet.dev,app.plateforme.com",
      customDomainZone: "curanet.dev",
      customDomainCertificateArn: CERT_ARN,
    });
    template.hasResourceProperties("AWS::ElasticLoadBalancingV2::Listener", {
      Certificates: [{ CertificateArn: CERT_ARN }],
      Port: 443,
    });
  });

  test("several domains inside our own zone stay allowed", () => {
    const template = synth({
      customDomain: "app.curanet.dev,api.curanet.dev",
    });
    template.hasResourceProperties("AWS::CertificateManager::Certificate", {
      DomainName: "app.curanet.dev",
      SubjectAlternativeNames: ["api.curanet.dev"],
    });
  });
});

describe("AwsEcsDeployStack private task subnets", () => {
  const savedEnv = process.env;
  afterEach(() => {
    process.env = savedEnv;
  });

  const networkOf = (template: Template) =>
    Object.values(template.findResources("AWS::ECS::Service"))[0].Properties
      .NetworkConfiguration.AwsvpcConfiguration;

  test("keeps public subnets and a public IP by default", () => {
    const template = synth({});
    expect(networkOf(template).AssignPublicIp).toBe("ENABLED");
  });

  test("runs tasks in private subnets without a public IP when privateTasks is true", () => {
    const publicSubnets = networkOf(synth({})).Subnets;
    const template = synth({ privateTasks: "true" });
    const network = networkOf(template);
    expect(network.AssignPublicIp).toBe("DISABLED");
    expect(network.Subnets).not.toEqual(publicSubnets);
    // The load balancer itself stays internet-facing.
    template.hasResourceProperties("AWS::ElasticLoadBalancingV2::LoadBalancer", {
      Scheme: "internet-facing",
    });
  });

  test("ignores any value other than \"true\"", () => {
    expect(networkOf(synth({ privateTasks: "yes" })).AssignPublicIp).toBe("ENABLED");
  });
});

describe("AwsEcsDeployStack secret store", () => {
  const savedEnv = process.env;
  afterEach(() => {
    process.env = savedEnv;
  });

  const projectEnv = JSON.stringify({
    API_KEY: "secret://s3cr3t",
    dbUrl: "secret://postgres://u:p@h/db",
    PUBLIC_FLAG: "on",
  });

  test("defaults to one Secrets Manager secret per secret:// value", () => {
    const template = synth({ hereyaProjectEnv: projectEnv });
    template.resourceCountIs("AWS::SecretsManager::Secret", 2);
    template.resourceCountIs("Custom::SecureParameter", 0);
    template.hasResourceProperties("AWS::SecretsManager::Secret", {
      Name: "/TestStack/API_KEY",
    });
  });

  test("secretStore=ssm writes SecureString parameters instead of secrets", () => {
    const template = synth({ hereyaProjectEnv: projectEnv, secretStore: "ssm" });
    template.resourceCountIs("AWS::SecretsManager::Secret", 0);
    template.resourceCountIs("Custom::SecureParameter", 2);
    template.hasResourceProperties("Custom::SecureParameter", {
      Name: "/hereya/TestStack/API_KEY",
      Value: "s3cr3t",
    });
    template.hasResourceProperties("AWS::Lambda::Function", {
      Runtime: "nodejs22.x",
    });
    const [taskDef] = Object.values(
      template.findResources("AWS::ECS::TaskDefinition")
    ) as Array<{ Properties: { ContainerDefinitions: any[] } }>;
    const container = taskDef.Properties.ContainerDefinitions[0];
    const apiKey = container.Secrets.find((s: any) => s.Name === "API_KEY");
    expect(JSON.stringify(apiKey.ValueFrom)).toContain(":parameter/hereya/TestStack/API_KEY");
    expect(container.Environment).toEqual(
      expect.arrayContaining([{ Name: "PUBLIC_FLAG", Value: "on" }])
    );
  });

  test("secretStore=ssm makes the task definition wait for the parameters", () => {
    const template = synth({ hereyaProjectEnv: projectEnv, secretStore: "ssm" });
    const taskDefs = template.findResources("AWS::ECS::TaskDefinition");
    const [taskDef] = Object.values(taskDefs) as Array<{ DependsOn?: string[] }>;
    const params = Object.keys(template.findResources("Custom::SecureParameter"));
    expect(taskDef.DependsOn).toEqual(expect.arrayContaining(params));
  });

  test("secretStore=ssm without secrets creates no writer function", () => {
    const template = synth({ secretStore: "ssm" });
    template.resourceCountIs("Custom::SecureParameter", 0);
    template.resourceCountIs("AWS::Lambda::Function", 0);
  });

  test("rejects an unknown secretStore", () => {
    expect(() => synth({ secretStore: "vault" })).toThrow(/secretStore/);
  });
});
