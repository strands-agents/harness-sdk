import * as cdk from 'aws-cdk-lib';
import { Template, Match } from 'aws-cdk-lib/assertions';
import { CodeBuildRunnerStack } from '../lib/stacks/codebuild-runner-stack';

const CONNECTION_ARN = 'arn:aws:codeconnections:us-east-2:123456789012:connection/abc';

function synth(macos?: boolean): Template {
  const stack = new CodeBuildRunnerStack(new cdk.App(), 'Runner', {
    env: { account: '123456789012', region: 'us-east-2' },
    connectionArn: CONNECTION_ARN,
    organization: 'example',
    repositories: ['harness-sdk', 'evals.js'],
    projectName: 'runner',
    macos,
  });
  return Template.fromStack(stack);
}

test('creates a runner project on the given connection and organization with no host kernel and no connection resource', () => {
  const template = synth();

  template.resourceCountIs('AWS::CodeConnections::Connection', 0);
  template.hasResourceProperties('AWS::Logs::LogGroup', { LogGroupName: '/aws/codebuild/runner-linux', RetentionInDays: 30 });
  template.hasResourceProperties('AWS::CodeBuild::Project', {
    Name: 'runner-linux',
    Source: {
      Type: 'GITHUB',
      Location: 'CODEBUILD_DEFAULT_WEBHOOK_SOURCE_LOCATION',
      Auth: { Type: 'CODECONNECTIONS', Resource: CONNECTION_ARN },
      BuildSpec: Match.stringLikeRegexp('^version: "0.2"\\nrun-as: runner\\n'),
    },
    Environment: Match.objectLike({ Image: 'aws/codebuild/standard:8.0', HostKernel: Match.absent() }),
    Triggers: {
      Webhook: true,
      BuildType: 'BUILD',
      ScopeConfiguration: { Name: 'example', Scope: 'GITHUB_ORGANIZATION' },
      FilterGroups: [
        [
          { Type: 'EVENT', Pattern: 'WORKFLOW_JOB_QUEUED' },
          { Type: 'REPOSITORY_NAME', Pattern: '^(harness-sdk|evals\\.js)$' },
        ],
      ],
    },
  });
  template.hasResourceProperties('AWS::IAM::Role', {
    Policies: [
      {
        PolicyName: 'Runner',
        PolicyDocument: {
          Statement: Match.arrayWith([
            Match.objectLike({
              Action: ['codeconnections:GetConnection', 'codeconnections:GetConnectionToken'],
              Resource: CONNECTION_ARN,
            }),
          ]),
        },
      },
    ],
  });
});

test('runs a macOS project on its own five-instance fleet as cbuser', () => {
  const macos = synth(true);
  macos.hasResourceProperties('AWS::CodeBuild::Fleet', { Name: 'runner-fleet', EnvironmentType: 'MAC_ARM', BaseCapacity: 5 });
  macos.hasResourceProperties('AWS::CodeBuild::Project', {
    Source: Match.objectLike({ BuildSpec: Match.stringLikeRegexp('run-as: cbuser\\n[\\s\\S]*HOME: /Users/cbuser') }),
    Environment: Match.objectLike({ Type: 'MAC_ARM', Fleet: { FleetArn: Match.anyValue() } }),
  });
  synth().resourceCountIs('AWS::CodeBuild::Fleet', 0);
});

test('adds a Windows EC2 project with the long-path buildspec next to the Linux one', () => {
  const template = synth();
  template.resourceCountIs('AWS::CodeBuild::Project', 2);
  template.resourceCountIs('AWS::IAM::Role', 1);
  template.hasResourceProperties('AWS::CodeBuild::Project', {
    Name: 'runner-windows',
    Source: Match.objectLike({ BuildSpec: Match.stringLikeRegexp('core.longpaths true[\\s\\S]*LongPathsEnabled') }),
    Environment: Match.objectLike({ Type: 'WINDOWS_EC2', Image: 'aws/codebuild/ami/windows-base:2022' }),
  });
});
