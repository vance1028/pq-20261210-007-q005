import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { compileBench, fit, held, makePlan, makeSegmentedPlan } from './bench.js';

const directory = await mkdtemp(join(tmpdir(), 'flowglass-demo-'));
try {
  const [first, second, splitSame, splitUpdate] = compileBench(directory);
  const cli = fileURLToPath(new URL('../cli/main.js', import.meta.url));
  const plan = makePlan();
  const planFile = join(directory, 'plan.json');
  await writeFile(planFile, JSON.stringify(plan));
  const local = join(directory, 'archive');
  const remote = join(directory, 'other-workbench');
  function cliAt(location, ...args) {
    return JSON.parse(execFileSync(process.execPath, [cli, '--archive', location, ...args],
      { timeout: 8500, encoding: 'utf8' }));
  }
  const call = (...args) => cliAt(local, ...args);
  async function gather(binary, probeIds, planPath = planFile) {
    const acquired = call('acquire-trusted', binary, 'intake-02', planPath, ...probeIds);
    const file = join(directory, acquired.identity + '.json');
    await writeFile(file, JSON.stringify(acquired.document));
    return call('submit', planPath, file);
  }
  const narrow = await gather(first, ['zero']);
  const ambiguous = call('analyze', narrow.id);
  assert.equal(ambiguous.outcome, 'ambiguous');
  assert.equal(call('issue', narrow.id).issued, false);
  const suggested = call('suggest', narrow.id);
  assert.equal(suggested.reason, 'distinguish-layouts');
  assert.ok(suggested.probes.some(probe => probe.probe === 'rise'));
  const trained = await gather(first, [suggested.probes[0].probe]);
  const checked = await gather(first, held);
  const afterFit = call('analyze', narrow.id, trained.id);
  assert.equal(afterFit.outcome, 'more-evidence');
  const approved = call('issue', narrow.id, trained.id, checked.id);
  assert.equal(approved.issued, true);
  const baseTrial = call('trial', checked.id, 'check-low');
  const reading = call('read', approved.saved, baseTrial.payload);
  assert.deepEqual(reading.values.map(item => [item.field, item.numerator]), [
    ['conductance', '312'], ['level', '-55'], ['temperature', '-18'],
  ]);
  const secondCapture = await gather(second, [...fit, ...held]);
  const other = call('issue', secondCapture.id);
  assert.equal(other.issued, true);
  const diff = call('compare', approved.saved, other.saved);
  assert.equal(diff.changedBuild, true);
  assert.equal(diff.readerCompatible, false);
  assert.equal(diff.fields.filter(item => item.kind === 'reader-change').length, 3);
  const secondTrial = call('trial', secondCapture.id, 'check-low');
  assert.notEqual(secondTrial.payload, baseTrial.payload);
  assert.deepEqual(call('read', other.saved, secondTrial.payload).values.map(item => item.numerator),
    reading.values.map(item => item.numerator));
  const transfer = call('export', approved.saved);
  const packageFile = join(directory, 'portable.json');
  await writeFile(packageFile, JSON.stringify(transfer));
  const imported = cliAt(remote, 'import', packageFile);
  assert.equal(imported.card, approved.saved);
  assert.deepEqual(cliAt(remote, 'read', imported.card, baseTrial.payload), reading);

  // 二段响应：旧采集程序先送低字段、再送高字段
  const segPlan = makeSegmentedPlan();
  const segPlanFile = join(directory, 'segmented-plan.json');
  await writeFile(segPlanFile, JSON.stringify(segPlan));
  const segFit = await gather(splitSame, ['zero', 'rise', 'negative'], segPlanFile);
  const segHeld = await gather(splitSame, held, segPlanFile);
  const segAnalysis = call('analyze', segFit.id, segHeld.id);
  assert.equal(segAnalysis.outcome, 'qualified');
  assert.equal(segAnalysis.incoming.find(trial => trial.id === 'rise').kind, 'composed');
  const segApproved = call('issue', segFit.id, segHeld.id);
  assert.equal(segApproved.issued, true);
  const segTrial = call('trial', segHeld.id, 'check-low');
  assert.equal(segTrial.kind, 'composed');
  const segParts = segTrial.parts.map(part => part.frames[0]);
  const segReading = call('read-parts', segApproved.saved, segTrial.build, ...segParts);
  assert.equal(segReading.sameMeasurement, true);
  assert.deepEqual(segReading.values.map(item => [item.field, item.status, item.numerator]), [
    ['conductance', 'ok', '312'], ['flow', 'ok', '80817'], ['level', 'ok', '-55'], ['temperature', 'ok', '-18'],
  ]);
  assert.equal(segReading.values.find(item => item.field === 'flow').basis.kind, 'composed');
  const lowOnly = call('read-parts', segApproved.saved, segTrial.build, segParts[0]);
  assert.deepEqual(lowOnly.values.map(item => [item.field, item.status]), [
    ['conductance', 'missing-part'], ['flow', 'missing-part'], ['level', 'ok'], ['temperature', 'ok'],
  ]);
  const crossed = await gather(splitUpdate, ['zero', 'rise', 'negative', ...held], segPlanFile);
  const crossedAnalysis = call('analyze', crossed.id);
  assert.equal(crossedAnalysis.outcome, 'ambiguous');
  assert.equal(crossedAnalysis.incoming[0].kind, 'conflicted');
  assert.equal(crossedAnalysis.fields.find(field => field.id === 'flow').fit, 0);
  assert.equal(crossedAnalysis.fields.find(field => field.id === 'level').fit, 3);
  assert.equal(call('issue', crossed.id).issued, false);
  const segTransfer = call('export', segApproved.saved);
  const segPackageFile = join(directory, 'segmented-portable.json');
  await writeFile(segPackageFile, JSON.stringify(segTransfer));
  const segRemote = join(directory, 'segmented-remote');
  const segImported = cliAt(segRemote, 'import', segPackageFile);
  assert.equal(segImported.card, segApproved.saved);
  assert.deepEqual(cliAt(segRemote, 'read-parts', segImported.card, segTrial.build, ...segParts).values,
    segReading.values);

  console.log(JSON.stringify({
    outcomes: [ambiguous.outcome, afterFit.outcome, approved.issued && 'qualified'],
    originalLayouts: ambiguous.search.layoutCount,
    discriminator: suggested.probes[0].probe,
    leftBuild: approved.card.build, rightBuild: other.card.build,
    samePhysicalReferences: reading.values.map(item => [item.field, item.numerator]),
    differentPayloads: [baseTrial.payload, secondTrial.payload],
    readerCompatible: diff.readerCompatible,
    portableCardVerified: imported.card === approved.saved,
    segmented: {
      outcome: segAnalysis.outcome,
      longField: segReading.values.find(item => item.field === 'flow').numerator,
      longFieldBasis: segReading.values.find(item => item.field === 'flow').basis,
      lowPartOnly: lowOnly.values.map(item => [item.field, item.status]),
      crossedUpdate: {
        outcome: crossedAnalysis.outcome,
        flowFitGroups: crossedAnalysis.fields.find(field => field.id === 'flow').fit,
        levelFitGroups: crossedAnalysis.fields.find(field => field.id === 'level').fit,
      },
      remotePartsVerified: segImported.card === segApproved.saved,
    },
  }, null, 2));
} finally {
  await rm(directory, { recursive: true, force: true });
}
