const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const RELEASE_V1_PATH = path.join(REPO_ROOT, 'deploy', 'releases', 'v1.0.0.json');
const WORKFLOW_PATH = path.join(REPO_ROOT, '.github', 'workflows', 'build-production.yml');

const EXPECTED_BACKEND_REPO = 'ghcr.io/aditya-ag7/onlinejudge-backend';
const EXPECTED_RUNNER_REPO = 'ghcr.io/aditya-ag7/onlinejudge-runner';
const SHA256_REF_PATTERN = (repo) => new RegExp(`^${repo.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}@sha256:[a-f0-9]{64}$`);

function validateReleaseRecord(record) {
  if (!record || typeof record !== 'object' || Array.isArray(record)) {
    return { ok: false, reason: 'Release record must be a JSON object' };
  }
  if (typeof record.release_version !== 'string' || !/^v\d+\.\d+\.\d+$/.test(record.release_version)) {
    return { ok: false, reason: 'Invalid release_version format' };
  }
  if (typeof record.source_revision !== 'string' || !/^[a-fA-F0-9]{40}$/.test(record.source_revision)) {
    return { ok: false, reason: 'source_revision must be a full 40-character hex SHA' };
  }
  if (typeof record.backend_image !== 'string' || !SHA256_REF_PATTERN(EXPECTED_BACKEND_REPO).test(record.backend_image)) {
    return { ok: false, reason: 'backend_image must be an immutable SHA-256 digest under the expected backend repository' };
  }
  if (typeof record.runner_image !== 'string' || !SHA256_REF_PATTERN(EXPECTED_RUNNER_REPO).test(record.runner_image)) {
    return { ok: false, reason: 'runner_image must be an immutable SHA-256 digest under the expected runner repository' };
  }
  if (record.architecture !== 'linux/amd64') {
    return { ok: false, reason: 'architecture must be linux/amd64' };
  }
  if (typeof record.ci_image_build_verified !== 'boolean' || typeof record.ci_runtime_verified !== 'boolean') {
    return { ok: false, reason: 'CI verification flags must be booleans' };
  }
  if (record.ci_runtime_verified === false && !record.ci_runtime_failure_classification) {
    return { ok: false, reason: 'Unverified CI runtime must include ci_runtime_failure_classification' };
  }

  // Distinct CI vs Azure verification: an environment-restricted CI result never suffices for public approval
  if (record.public_deployment_verified === true) {
    const azureFlags = [
      'azure_runtime_compatibility_verified',
      'azure_combined_security_verified',
      'azure_private_integration_verified',
      'azure_resource_benchmark_verified',
    ];
    for (const flag of azureFlags) {
      if (record[flag] !== true) {
        return {
          ok: false,
          reason: `Public deployment requires explicit Azure verification (${flag}=true), independent of CI`,
        };
      }
    }
    if (record.ci_image_build_verified !== true) {
      return { ok: false, reason: 'Public deployment requires ci_image_build_verified=true' };
    }
  }

  return { ok: true, reason: null };
}

test('deploy/releases/v1.0.0.json passes schema, provenance, and distinct CI/Azure verification checks', () => {
  const record = JSON.parse(fs.readFileSync(RELEASE_V1_PATH, 'utf8'));
  const res = validateReleaseRecord(record);
  assert.deepEqual(res, { ok: true, reason: null });

  assert.equal(record.release_version, 'v1.0.0');
  assert.equal(record.source_revision, '3356877ada40adf4ffda4acdf4f7446629a9a816');
  assert.equal(
    record.backend_image,
    'ghcr.io/aditya-ag7/onlinejudge-backend@sha256:301cf902cff279912b85dce2dcf2ec3de0072beb0167a6a2abac3d42caef9bd8'
  );
  assert.equal(
    record.runner_image,
    'ghcr.io/aditya-ag7/onlinejudge-runner@sha256:7d5eb95a46b2a2a33133d526305d4d1493406d7a4fbc264c69490524c72bcd7c'
  );
  assert.equal(record.ci_image_build_verified, true);
  assert.equal(record.ci_runtime_verified, false);
  assert.equal(record.ci_runtime_failure_classification, 'environment_restriction');
  assert.equal(record.azure_runtime_compatibility_verified, true);
  assert.equal(record.azure_combined_security_verified, true);
  assert.equal(record.azure_private_integration_verified, true);
  assert.equal(record.azure_resource_benchmark_verified, true);
  assert.equal(record.public_deployment_verified, true);
  assert.equal(record.approval_date, '2026-12-24');
  assert.match(record.evidence.installed_security_suite, /13\/14/);
  assert.match(record.evidence.cgroup_pid_observer, /pids\.max=30/);
  assert.match(record.evidence.cgroup_pid_observer, /pids\.peak=30/);
});

test('validateReleaseRecord rejects mutable tags, wrong repos, short revisions, and CI-only public approval', () => {
  const base = JSON.parse(fs.readFileSync(RELEASE_V1_PATH, 'utf8'));

  assert.equal(validateReleaseRecord({ ...base, source_revision: '3356877' }).ok, false);
  assert.equal(validateReleaseRecord({ ...base, backend_image: `${EXPECTED_BACKEND_REPO}:latest` }).ok, false);
  assert.equal(
    validateReleaseRecord({
      ...base,
      runner_image: `ghcr.io/other/onlinejudge-runner@sha256:${'a'.repeat(64)}`,
    }).ok,
    false
  );

  // Environment-restricted CI result cannot auto-approve public deployment without Azure verification
  const ciOnlyPublic = {
    ...base,
    ci_runtime_verified: false,
    ci_runtime_failure_classification: 'environment_restriction',
    azure_combined_security_verified: false,
    public_deployment_verified: true,
  };
  const ciOnlyRes = validateReleaseRecord(ciOnlyPublic);
  assert.equal(ciOnlyRes.ok, false);
  assert.match(ciOnlyRes.reason, /azure_combined_security_verified/);
});

test('build-production.yml emits publication-metadata JSON artifact from workflow outputs', () => {
  const wf = fs.readFileSync(WORKFLOW_PATH, 'utf8');
  assert.match(wf, /name:\s*Generate publication metadata artifact/);
  assert.match(wf, /"source_revision":\s*os\.environ\["SOURCE_REVISION"\]/);
  assert.match(wf, /"backend_image":\s*os\.environ\["BACKEND_IMAGE"\]/);
  assert.match(wf, /"runner_image":\s*os\.environ\["RUNNER_IMAGE"\]/);
  assert.match(wf, /"publication_tag":\s*os\.environ\["PUBLICATION_TAG"\]/);
  assert.match(wf, /"image_build_verified":\s*image_build_verified/);
  assert.match(wf, /"ci_runtime_verified":\s*ci_runtime_verified/);
  assert.match(wf, /"ci_runtime_failure_classification":\s*failure_classification/);
  assert.match(wf, /"github_run_id":\s*os\.environ\["PUBLICATION_RUN_ID"\]/);
  assert.match(wf, /uses:\s*actions\/upload-artifact@ea165f8d65b6e75b540449e92b4886f43607fa02/);
  assert.match(wf, /name:\s*publication-metadata/);
});
