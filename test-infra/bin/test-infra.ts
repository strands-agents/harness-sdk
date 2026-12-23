#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { StrandsTestInfraStack } from '../lib/stacks/test-infra-stack';
import { CodeBuildRunnerStack } from '../lib/stacks/codebuild-runner-stack';
import { TestFeature, VALID_TEST_FEATURES } from '../lib/constants';

const app = new cdk.App();

// Optionally narrow which features deploy via `-c testFeatures=a,b`;
// defaults to all features when unset.
const featuresContext = app.node.tryGetContext('testFeatures');
const testFeatures =
  typeof featuresContext === 'string'
    ? featuresContext.split(',').map((g) => {
        const trimmed = g.trim();
        if (!VALID_TEST_FEATURES.includes(trimmed as TestFeature)) {
          throw new Error(
            `Unknown test feature: "${trimmed}". Valid features: ${VALID_TEST_FEATURES.join(', ')}`,
          );
        }
        return trimmed as TestFeature;
      })
    : undefined;

// Internal Strands deploys set this to attach the legacy base policy to the
// test role; community deploys leave it unset.
const internal = process.env.STRANDS_TEST_INFRA_INTERNAL === 'true';

const account = process.env.STRANDS_TEST_INFRA_DEPLOYMENT_ACCOUNT
  ?? process.env.CDK_DEFAULT_ACCOUNT
  ?? process.env.AWS_ACCOUNT_ID;
const region = process.env.STRANDS_TEST_INFRA_DEPLOYMENT_REGION
  ?? process.env.CDK_DEFAULT_REGION
  ?? process.env.AWS_REGION;
if (!account || !region) {
  throw new Error(
    'Could not determine deployment account/region. Either configure AWS CLI credentials or set STRANDS_TEST_INFRA_DEPLOYMENT_ACCOUNT and STRANDS_TEST_INFRA_DEPLOYMENT_REGION.',
  );
}

new StrandsTestInfraStack(app, 'StrandsTestInfraStack', {
  env: { account, region },
  testFeatures,
  internal,
});

// The runner stack exists only when a connection is supplied; the connection itself is never created here.
const connectionArn = process.env.STRANDS_TEST_INFRA_CODEBUILD_CONNECTION_ARN;
if (connectionArn) {
  const repositories = process.env.STRANDS_TEST_INFRA_CODEBUILD_REPOSITORIES?.split(',').map((name) => name.trim()).filter(Boolean);
  if (!repositories?.length) {
    throw new Error('STRANDS_TEST_INFRA_CODEBUILD_REPOSITORIES is required with STRANDS_TEST_INFRA_CODEBUILD_CONNECTION_ARN.');
  }
  const runner = {
    connectionArn,
    organization: 'strands-agents',
    repositories,
  };
  const projectName = 'strands-agents';
  // Linux and Windows project live in the US for lower latency.
  new CodeBuildRunnerStack(app, 'StrandsCodeBuildStack', {
    env: { account, region: 'us-east-1' },
    projectName,
    ...runner,
  });
  // MacOS project and fleet live in ap-southeast-2 because there is no MacOS fleet capacity in the US regions.
  new CodeBuildRunnerStack(app, 'StrandsCodeBuildMacosStack', {
    env: { account, region: 'ap-southeast-2' },
    projectName: `${projectName}-macos`,
    macos: true,
    ...runner,
  });
}
