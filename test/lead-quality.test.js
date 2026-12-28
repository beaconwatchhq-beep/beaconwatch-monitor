// Regression tests for the lead-quality filters. Dependency-free: run with
//   node test/lead-quality.test.js   (or `npm test`).
// These lock in the fixes from the Dec-2026 data-quality audit so the exact
// false positives it caught can't quietly come back.

const assert = require('node:assert');
const { classifyLead, NEWS_EXCLUDE } = require('../scripts/check-alerts.js');
const { classifyBuildingType } = require('../lib/buildingType.js');

let passed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log(`  ok  ${name}`); }
  catch (err) { console.error(`  FAIL ${name}\n       ${err.message}`); process.exitCode = 1; }
}

console.log('NWS alerts are never a commercial building lead:');
// A bare county flood warning used to be tagged commercial because the NWS
// office signature "...by NWS State College PA" matched the 'college' keyword.
test('Flood Warning w/ "State College" office signature is not commercial', () => {
  const lead = classifyLead({
    source: 'NWS', title: 'Flood Warning', severity: 'Severe',
    headline: 'Flood Warning issued December 26 at 10:51AM EST until December 27 at 12:00AM EST by NWS State College PA',
  });
  assert.strictEqual(lead.commercial, false);
  assert.strictEqual(lead.buildingType, 'other');
});
test('Flood Watch is not commercial', () => {
  assert.strictEqual(classifyLead({ source: 'NWS', title: 'Flood Watch', severity: 'Severe', headline: 'Flood Watch ... by NWS State College PA' }).commercial, false);
});

console.log('"mill" no longer fires on road / place names:');
test('"Water rescue near Michaels Mill Road" is not industrial', () => {
  assert.strictEqual(classifyBuildingType('water rescue near michaels mill road and buckeystown pike').buildingType, 'other');
});
test('real mill losses still classify as industrial', () => {
  assert.strictEqual(classifyBuildingType('steel mill explosion').buildingType, 'industrial');
  assert.strictEqual(classifyBuildingType('three-alarm mill fire guts building').buildingType, 'industrial');
  assert.strictEqual(classifyBuildingType('paper mill destroyed in blaze').buildingType, 'industrial');
});

console.log('NEWS aftermath / retrospective headlines are excluded:');
for (const t of [
  'After Tucson Warehouse Fire, Market on the Move Plans January 2027 Reopening - Hoodline',
  'From Flood Damage to Recovery: Sioux Rapids Clinic Returns Home - Storm Lake Radio',
  'Lewis County Board of Education navigates leadership changes, flood damage - WV News',
]) {
  test(`excluded: ${t.slice(0, 55)}...`, () => assert.ok(NEWS_EXCLUDE.test(t)));
}

console.log('Fresh commercial losses are NOT excluded:');
for (const t of [
  'Structural collapse at Great Lakes Cheese factory in Franklinville NY - the wellsville sun',
  'LyondellBasell chemical plant fire prompts shelter-in-place order in Texas',
  'Family-owned business destroyed in San Jose warehouse fire - NBC Bay Area',
]) {
  test(`kept: ${t.slice(0, 55)}...`, () => assert.ok(!NEWS_EXCLUDE.test(t)));
}

console.log(`\n${passed} assertions passed.`);
