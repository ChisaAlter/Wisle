import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { parse } from 'yaml';

const ROOT = path.resolve(import.meta.dirname, '..');
const WORKFLOW_PATH = path.join(ROOT, '.github/workflows/release-android.yml');

function loadWorkflow() {
  const raw = fs.readFileSync(WORKFLOW_PATH, 'utf8');
  return { raw, workflow: parse(raw) };
}

test('release-android.yml isolates build-and-test, sign-and-verify, and publish jobs with strict permissions and environments', () => {
  const { workflow } = loadWorkflow();

  assert.deepEqual(workflow.permissions, { contents: readOnly() });
  assert.deepEqual(Object.keys(workflow.jobs), ['build-and-test', 'sign-and-verify', 'publish']);

  const build = workflow.jobs['build-and-test'];
  assert.deepEqual(build.permissions, { contents: 'read' });
  assert.equal(build.environment, undefined, 'build-and-test must not bind a deployment environment');
  const buildText = JSON.stringify(build);
  for (const forbidden of ['ANDROID_KEYSTORE_BASE64', 'ANDROID_KEYSTORE_PASSWORD', 'ANDROID_KEYSTORE_PATH', 'CNB_TOKEN']) {
    assert.equal(buildText.includes(forbidden), false, `build-and-test must not reference ${forbidden}`);
  }
  const buildUpload = build.steps.find((step) => String(step.uses || '').startsWith('actions/upload-artifact@'));
  assert.ok(buildUpload, 'build-and-test must upload unsigned artifact');
  assert.equal(buildUpload.with?.name, 'Wisle-android-unsigned');
  assert.match(String(buildUpload.with?.path || ''), /app-release-unsigned\.apk/);

  const sign = workflow.jobs['sign-and-verify'];
  assert.equal(sign.needs, 'build-and-test');
  assert.equal(sign.environment, 'android-release');
  assert.deepEqual(sign.permissions, { contents: 'read', actions: 'read' });
  assert.equal(
    sign.if,
    "github.repository == 'ChisaAlter/Wisle' && github.event_name == 'workflow_dispatch' && github.ref == 'refs/heads/main'",
  );
  assert.equal(sign.env, undefined, 'sign-and-verify must not expose signing secrets at job scope');

  const downloadUnsignedIdx = sign.steps.findIndex((step) =>
    String(step.run || '').includes('gh run download "$GITHUB_RUN_ID" --repo "$GITHUB_REPOSITORY" --name Wisle-android-unsigned'),
  );
  assert.ok(downloadUnsignedIdx >= 0, 'sign-and-verify must download Wisle-android-unsigned via gh run download');

  const secretSteps = sign.steps.filter((step) => {
    const stepText = JSON.stringify(step);
    return stepText.includes('ANDROID_KEYSTORE_BASE64') || stepText.includes('ANDROID_KEYSTORE_PASSWORD');
  });
  assert.equal(secretSteps.length, 1, 'signing secrets must be scoped to exactly one step in sign-and-verify');
  const signStep = secretSteps[0];
  const signRun = String(signStep.run || '');
  assert.match(signRun, /build-tools;36\.0\.0/);
  assert.match(signRun, /chmod 600/);
  assert.match(signRun, /zipalign/);
  assert.match(signRun, /apksigner" sign/);
  assert.match(signRun, /trap .* EXIT/);
  assert.match(signRun, /rm -f "\$ANDROID_KEYSTORE_PATH"/);
  assert.equal(signRun.includes('GITHUB_ENV'), false, 'signing step must not export keystore paths to GITHUB_ENV');

  const signIdx = sign.steps.indexOf(signStep);
  const emulatorIdx = sign.steps.findIndex((step) =>
    String(step.uses || '').startsWith('ReactiveCircus/android-emulator-runner@'),
  );
  const recordIdx = sign.steps.findIndex((step) =>
    String(step.run || '').includes('node scripts/record-android-release.mjs'),
  );
  assert.ok(downloadUnsignedIdx < signIdx, 'download must precede signing');
  assert.ok(signIdx < emulatorIdx, 'signing (and keystore cleanup trap) must complete before emulator runner starts');
  assert.ok(emulatorIdx < recordIdx, 'emulator smoke test must precede record-android-release.mjs');
  assert.equal(sign.steps[emulatorIdx].with?.script, 'node scripts/smoke-android.mjs');

  const signUpload = sign.steps.find((step) => String(step.uses || '').startsWith('actions/upload-artifact@'));
  assert.ok(signUpload, 'sign-and-verify must upload signed artifact');
  assert.equal(signUpload.with?.name, 'Wisle-android');

  const publish = workflow.jobs.publish;
  assert.equal(publish.needs, 'sign-and-verify');
  assert.equal(publish.environment, 'android-release-publish');
  assert.deepEqual(publish.permissions, {
    contents: 'write',
    actions: 'read',
    'id-token': 'write',
    attestations: 'write',
  });
  assert.equal(
    publish.if,
    "github.repository == 'ChisaAlter/Wisle' && github.event_name == 'workflow_dispatch' && inputs.publish && github.ref == 'refs/heads/main'",
  );
  const publishText = JSON.stringify(publish);
  for (const forbidden of ['ANDROID_KEYSTORE_BASE64', 'ANDROID_KEYSTORE_PASSWORD', 'ANDROID_KEYSTORE_PATH']) {
    assert.equal(publishText.includes(forbidden), false, `publish must not reference ${forbidden}`);
  }
  const downloadSignedIdx = publish.steps.findIndex((step) =>
    String(step.run || '').includes('gh run download "$GITHUB_RUN_ID" --repo "$GITHUB_REPOSITORY" --name Wisle-android'),
  );
  const publishStepIdx = publish.steps.findIndex((step) =>
    String(step.run || '').includes('node scripts/publish-android.mjs'),
  );
  assert.ok(downloadSignedIdx >= 0 && downloadSignedIdx < publishStepIdx, 'publish must download Wisle-android before running publish-android.mjs');
  const publishEnv = publish.steps[publishStepIdx].env || {};
  assert.equal(publishEnv.GH_TOKEN, '${{ github.token }}');
  assert.equal(publishEnv.CNB_TOKEN, '${{ secrets.CNB_TOKEN }}');
  assert.equal(publishEnv.CNB_REPO, '${{ vars.CNB_REPO }}');
  assert.equal(publishEnv.ANDROID_SIGNING_CERT_SHA256, '${{ vars.ANDROID_SIGNING_CERT_SHA256 }}');
  assert.equal(publishEnv.ANDROID_SOURCE_SHA, '${{ github.sha }}');
  assert.equal(publishEnv.ANDROID_ASSET_DIR, 'dist/android/release');
  const attestStepIdx = publish.steps.findIndex((step) =>
    String(step.uses || '').startsWith('actions/attest-build-provenance@'),
  );
  assert.ok(attestStepIdx > publishStepIdx, 'publish must attest published Android release assets after publish-android.mjs');
});

test('release-android.yml pins every action to a 40-character commit SHA', () => {
  const { workflow } = loadWorkflow();
  for (const [jobName, job] of Object.entries(workflow.jobs)) {
    for (const step of job.steps || []) {
      if (!step.uses) continue;
      assert.match(
        String(step.uses),
        /^[^@]+@[0-9a-f]{40}$/,
        `${jobName} step uses unpinned action: ${step.uses}`,
      );
    }
  }
});

function readOnly() {
  return 'read';
}
