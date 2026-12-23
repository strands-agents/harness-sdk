import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as codebuild from 'aws-cdk-lib/aws-codebuild';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as logs from 'aws-cdk-lib/aws-logs';

const RUNNER_USER = 'runner';
const TOOL_CACHE = '/opt/hostedtoolcache';

export interface CodeBuildRunnerStackProps extends cdk.StackProps {
  /** CodeConnections connection created outside CDK; this stack only references it. */
  readonly connectionArn: string;

  /** GitHub organization whose organization webhook feeds the runners. */
  readonly organization: string;

  /** Repositories in the organization whose workflow jobs the runners pick up. */
  readonly repositories: string[];

  /** Must match the `codebuild-<projectName>-...` label in the workflows' `runs-on`. */
  readonly projectName: string;

  /** Whether to run every job on a reserved macOS fleet. */
  readonly macos?: boolean;
}

// Read only by jobs labeled buildspec-override:true. Machine-wide settings made here persist into the runner.
const WINDOWS_BUILDSPEC = codebuild.BuildSpec.fromObjectToYaml({
  version: '0.2',
  env: { shell: 'powershell.exe' },
  phases: {
    install: {
      commands: [
        // CodeBuild's working directory pushes deep repo and site-packages paths past Windows' 260-character limit.
        'git config --system core.longpaths true',
        'New-ItemProperty -Path HKLM:\\SYSTEM\\CurrentControlSet\\Control\\FileSystem -Name LongPathsEnabled -Value 1 -PropertyType DWORD -Force',
        // Git's Unix tools (grep, sed...), on PATH in GitHub's image; CodeBuild carries $env changes into the runner.
        '$env:Path = "$env:ProgramFiles\\Git\\bin;$env:ProgramFiles\\Git\\usr\\bin;$env:Path"',
      ],
    },
  },
}).toBuildSpec();

// Read only by jobs labeled buildspec-override:true; runs the Linux runner as a non-root user.
const LINUX_BUILDSPEC = codebuild.BuildSpec.fromObjectToYaml({
  version: '0.2',
  'run-as': RUNNER_USER,
  // The image sets HOME=/root, which the runner user cannot read; git writes its global config there.
  // rustup stays in the image's /root/.cargo (already on PATH); toolchains install fresh in the runner's home,
  // since rust-toolchain.toml pins a different version than the image ships.
  env: {
    variables: {
      HOME: `/home/${RUNNER_USER}`,
      CARGO_HOME: '/root/.cargo',
      RUSTUP_HOME: `/home/${RUNNER_USER}/.rustup`,
      // setup-python's builds load libpython from this path, so the MCP stdio test servers can start.
      // Set here, not on the project, because Windows builds would get this Linux path too.
      AGENT_TOOLSDIRECTORY: TOOL_CACHE,
    },
  },
  phases: {
    install: {
      'run-as': 'root',
      commands: [
        `id ${RUNNER_USER} || useradd -m ${RUNNER_USER}`,
        `echo '${RUNNER_USER} ALL=(ALL) NOPASSWD:ALL' > /etc/sudoers.d/${RUNNER_USER}`,
        `mkdir -p ${TOOL_CACHE} && chown ${RUNNER_USER} ${TOOL_CACHE}`,
        // The image installs rustup and other toolchains under /root; let the runner reach and update them.
        'chmod 711 /root',
        `chown -R ${RUNNER_USER} /root/.cargo`,
      ],
    },
  },
}).toBuildSpec();

// Read only by jobs labeled buildspec-override:true. AWS documents run-as as Linux-only, but CodeBuild's runner
// bootstrap hands the runner folder to the run-as user on every non-Windows OS; Homebrew refuses to run as root.
// cbuser is the image's build user and owns /opt/homebrew.
const MACOS_USER = 'cbuser';
const MACOS_BUILDSPEC = codebuild.BuildSpec.fromObjectToYaml({
  version: '0.2',
  'run-as': MACOS_USER,
  env: { variables: { HOME: `/Users/${MACOS_USER}` } },
  phases: {
    install: {
      'run-as': 'root',
      commands: [
        // Passwordless sudo, as on GitHub's image; setup-python installs macOS Python from a .pkg with sudo.
        `echo '${MACOS_USER} ALL=(ALL) NOPASSWD: ALL' > /etc/sudoers.d/${MACOS_USER} && chmod 440 /etc/sudoers.d/${MACOS_USER}`,
        // Admin, as on GitHub's image: setup-python symlinks into the admin-writable /Library/Frameworks/Python.framework.
        `dseditgroup -o edit -a ${MACOS_USER} -t user admin`,
        // The image's tool cache lives under /Users/runner; earlier root builds may have left root-owned tools there.
        `mkdir -p /Users/runner/hostedtoolcache && chown -R ${MACOS_USER} /Users/runner/hostedtoolcache`,
      ],
    },
  },
}).toBuildSpec();

/** Creates a CodeBuild-hosted GitHub Actions runner project for one repository. */
export class CodeBuildRunnerStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: CodeBuildRunnerStackProps) {
    super(scope, id, props);

    const logGroupArn = this.formatArn({
      service: 'logs',
      resource: 'log-group',
      resourceName: `/aws/codebuild/${props.projectName}*`,
      arnFormat: cdk.ArnFormat.COLON_RESOURCE_NAME,
    });

    // Workflow jobs run as this role, so it gets only what starting a runner needs.
    const role = new iam.Role(this, 'ServiceRole', {
      assumedBy: new iam.ServicePrincipal('codebuild.amazonaws.com'),
      inlinePolicies: {
        Runner: new iam.PolicyDocument({
          statements: [
            new iam.PolicyStatement({
              actions: ['codeconnections:GetConnection', 'codeconnections:GetConnectionToken'],
              resources: [props.connectionArn],
            }),
            new iam.PolicyStatement({
              actions: ['logs:CreateLogStream', 'logs:PutLogEvents'],
              resources: [logGroupArn],
            }),
          ],
        }),
      },
    });
    role.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);

    const repositoryPattern = props.repositories.map((name) => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
    const filterGroup: codebuild.CfnProject.WebhookFilterProperty[] = [
      { type: 'EVENT', pattern: 'WORKFLOW_JOB_QUEUED' },
      { type: 'REPOSITORY_NAME', pattern: `^(${repositoryPattern})$` },
    ];

    let projects: { id: string; name: string; environment: codebuild.CfnProject.EnvironmentProperty; buildSpec: string }[];
    if (props.macos) {
      // On-demand CodeBuild has no macOS, so the project runs on this reserved fleet. Bills while it exists.
      const fleet = new codebuild.CfnFleet(this, 'MacosFleet', {
        name: `${props.projectName}-fleet`,
        environmentType: 'MAC_ARM',
        computeType: 'BUILD_GENERAL1_MEDIUM',
        imageId: 'aws/codebuild/macos-arm-base:26',
        baseCapacity: 1,
        overflowBehavior: 'QUEUE',
      });
      fleet.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);
      projects = [
        {
          id: 'MacosProject',
          name: props.projectName,
          environment: {
            type: 'MAC_ARM',
            computeType: 'BUILD_GENERAL1_MEDIUM',
            image: 'aws/codebuild/macos-arm-base:26',
            fleet: { fleetArn: fleet.attrArn },
          },
          buildSpec: MACOS_BUILDSPEC,
        },
      ];
    } else {
      projects = [
        {
          id: 'LinuxProject',
          name: `${props.projectName}-linux`,
          // No hostKernel: CodeBuild rejects Windows label overrides on a project that sets one.
          environment: { type: 'LINUX_CONTAINER', computeType: 'BUILD_GENERAL1_LARGE', image: 'aws/codebuild/standard:8.0' },
          buildSpec: LINUX_BUILDSPEC,
        },
        {
          // Windows shares the Linux project's region, role and webhook filters.
          id: 'WindowsProject',
          name: `${props.projectName}-windows`,
          environment: {
            type: 'WINDOWS_EC2',
            computeType: 'BUILD_GENERAL1_LARGE',
            image: 'aws/codebuild/ami/windows-base:2022',
          },
          buildSpec: WINDOWS_BUILDSPEC,
        },
      ];
    }

    for (const { id, name, environment, buildSpec } of projects) {
      // CodeBuild would otherwise create this group on the first build, with no expiry.
      const logGroup = new logs.LogGroup(this, `${id}Logs`, {
        logGroupName: `/aws/codebuild/${name}`,
        retention: logs.RetentionDays.ONE_MONTH,
        removalPolicy: cdk.RemovalPolicy.DESTROY,
      });
      const project = new codebuild.CfnProject(this, id, {
        name,
        serviceRole: role.roleArn,
        source: {
          type: 'GITHUB',
          // Required placeholder for an organization webhook.
          location: 'CODEBUILD_DEFAULT_WEBHOOK_SOURCE_LOCATION',
          auth: { type: 'CODECONNECTIONS', resource: props.connectionArn },
          buildSpec,
        },
        artifacts: { type: 'NO_ARTIFACTS' },
        environment,
        logsConfig: { cloudWatchLogs: { status: 'ENABLED', groupName: logGroup.logGroupName } },
        // Without the WORKFLOW_JOB_QUEUED filter the webhook starts plain builds instead of runners.
        triggers: {
          webhook: true,
          buildType: 'BUILD',
          scopeConfiguration: { name: props.organization, scope: 'GITHUB_ORGANIZATION' },
          filterGroups: [filterGroup],
        },
      });
      project.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);
      new cdk.CfnOutput(this, `${id}RunsOnLabel`, {
        value: `codebuild-${name}-\${{ github.run_id }}-\${{ github.run_attempt }}`,
      });
    }
  }
}
