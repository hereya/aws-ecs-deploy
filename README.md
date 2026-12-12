# hereya/aws-ecs-deploy

Deploys a containerized application to AWS ECS Fargate with an Application Load Balancer, optional HTTPS, custom domain, secret management, and IAM policy attachment.

## Installation

```bash
hereya add hereya/aws-ecs-deploy
```

## Configuration

| Parameter | Description | Default |
|---|---|---|
| `vpcId` | VPC ID to deploy into | Default VPC |
| `healthCheckPath` | ALB health check endpoint | `/` |
| `cpu` | Fargate CPU units | `512` |
| `memoryMiB` | Memory in MiB | `1024` |
| `desiredCount` | Number of tasks | `1` |
| `customDomain` | Custom domain(s), comma-separated | — |
| `customDomainZone` | Route 53 hosted zone name | Auto-detected from the primary domain, except with `customDomainCertificateArn` (then explicit only) |
| `customDomainCertificateArn` | Existing ACM certificate to use instead of issuing one (for domains not hosted in this account) | — |
| `additionalCertificateArns` | Extra ACM certificates attached to the HTTPS listener (SNI), comma-separated — how a customer-owned domain is served | — |
| `clusterName` | ECS cluster name | Auto-generated |
| `privateTasks` | `"true"` runs the tasks in the VPC's private subnets (routed to a NAT gateway), without a public IP: all outbound traffic leaves through the NAT's fixed IP (for partner APIs that whitelist source IPs). The ALB stays public. Requires private subnets with a NAT route in the task AZs | unset (public subnets + public IP) |
| `albIdleTimeout` | ALB idle timeout in seconds (raise for slow/large uploads) | AWS default (60) |
| `deregistrationDelay` | Target group connection-draining delay in seconds | AWS default (300) |
| `healthCheckInterval` | Seconds between target-group health checks | AWS default (30) |
| `healthCheckTimeout` | Health-check response timeout in seconds (must be < interval) | AWS default (5) |
| `healthyThresholdCount` | Consecutive successes to mark a task healthy | AWS default (5) |
| `unhealthyThresholdCount` | Consecutive failures to mark a task unhealthy | AWS default (2) |
| `healthCheckGracePeriod` | ECS grace period (seconds) before health checks can fail a task | AWS default (60) |

## Features

### Deployment tuning

`deregistrationDelay` controls how long the load balancer keeps draining connections to an old task before it is fully removed during a rolling deploy. The AWS default is **300s**, and because ECS waits for old tasks to finish draining before reporting the service as stable, that default dominates deploy time. Lowering it (e.g. `60`–`120`) makes deploys finish faster. Keep it comfortably above your longest expected request so in-flight requests still complete during a deploy. Left unset, the AWS default is preserved.

The **health-check** knobs govern how fast a fresh task reaches steady-state. With the AWS defaults (interval `30s` × healthy threshold `5`) a new task takes ~150s to be marked healthy, and ECS waits for that before the service is stable — so this usually dominates rolling-deploy time. Lowering `healthCheckInterval` (e.g. `15`) and `healthyThresholdCount` (e.g. `2`) marks tasks healthy in ~30s. `healthCheckTimeout` must stay below `healthCheckInterval`. Set `healthCheckGracePeriod` comfortably above container boot + first-healthy time (e.g. `120`) so ECS doesn't kill a still-booting task and churn a replacement mid-deploy. All are left at AWS defaults when unset.

### Custom Domain & HTTPS

Set `customDomain` to automatically provision an ACM certificate validated via Route 53 DNS, with HTTP-to-HTTPS redirect. Supports multiple domains (comma-separated), with the first used as the primary.

### Customer-owned domains

A certificate can only be DNS-validated automatically inside a Route 53 zone of
this account, so a domain belonging to someone else needs its certificate issued
**out of band** (the owner adds the validation records once) and then simply
handed to the deployment:

| Situation | Configuration |
|---|---|
| Everything on our own domain | `customDomain` only — unchanged |
| Our domain **plus** a customer's | `customDomain` (ours) + `additionalCertificateArns` (theirs) |
| Only domains we do not host | `customDomainCertificateArn` + explicit `customDomainZone` if any record is still wanted |

A domain outside `customDomainZone` with **no** supplied certificate is refused at synth time: issuing one here would validate that name through our own zone, where the records prove nothing, so ACM never issues and the deploy hangs before failing. The error names both ways out.

The load balancer routes on the certificate presented by SNI, not on the host
name, so an extra certificate is all it takes to serve a new domain; the
customer aliases their domain to the `LoadBalancerDnsName` output. Domains
outside `customDomainZone` deliberately get **no** Route 53 record here —
their DNS belongs to their owner.

### Secret Management

Environment variables prefixed with `secret://` are stored outside the task definition and injected securely into the container. The `secretStore` parameter picks where:

| `secretStore` | Storage | Cost |
|---|---|---|
| `secretsmanager` (default) | One Secrets Manager secret per value, named `/<stack>/<KEY>` | Billed per secret per month |
| `ssm` | One SSM Parameter Store `SecureString` (standard tier, AWS-managed `aws/ssm` key) per value, named `/hereya/<stack>/<KEY>` | No monthly charge |

CloudFormation cannot create `SecureString` parameters, so with `ssm` each value is written by a small purpose-built custom resource that never logs a value. Switching an existing deployment from `secretsmanager` to `ssm` is a regular rolling deploy: the parameters and the new task definition are created first, and the old secrets are deleted only once the update has succeeded.

### IAM Policies

Environment variables prefixed with `IAM_POLICY_` or `iamPolicy` are parsed as JSON IAM policy documents and attached to the ECS task role.
