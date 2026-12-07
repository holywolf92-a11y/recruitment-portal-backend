/**
 * Offline test for CVs refused as duplicates (same CNIC / passport as an existing profile).
 * Run: npm run test:duplicate-profile
 */
import assert from 'node:assert/strict';
import { checkDuplicateProfileForCv } from '../services/duplicateProfileCheck';
import { CandidateMatcher } from '../services/candidateMatcher';

const conflictReasons = (criteria: any, existing: any) => CandidateMatcher.getHardIdConflictReasons(criteria, existing);
const lookup = (rows: any[]) => async () => rows;

const cases: Array<[string, () => Promise<void>]> = [
  ['one active profile, same person: attach', async () => {
    const r = await checkDuplicateProfileForCv(
      { name: 'Muhammad Asif', father_name: 'Muhammad Akram', passport: 'AB1234567' },
      { findDuplicates: lookup([{ id: 'c1', status: 'Applied', name: 'Muhammad Asif', father_name: 'Muhammad Akram', matchReason: 'Passport' }]), conflictReasons },
    );
    assert.equal(r.attachId, 'c1');
    assert.equal(r.note.reason, 'attached');
  }],
  ['one detail differs (spelling of the name): still attach', async () => {
    const r = await checkDuplicateProfileForCv(
      { name: 'Asif Ali', father_name: 'Muhammad Akram', passport: 'AB1234567' },
      { findDuplicates: lookup([{ id: 'c1', status: 'Applied', name: 'Muhammad Asif', father_name: 'Muhammad Akram', matchReason: 'Passport' }]), conflictReasons },
    );
    assert.equal(r.attachId, 'c1');
  }],
  ['name and father name both differ: maybe another person, review', async () => {
    const r = await checkDuplicateProfileForCv(
      { name: 'Bilal Hussain', father_name: 'Ghulam Rasool', cnic: '35202-1234567-1' },
      { findDuplicates: lookup([{ id: 'c2', status: 'Applied', name: 'Muhammad Asif', father_name: 'Muhammad Akram', matchReason: 'CNIC' }]), conflictReasons },
    );
    assert.equal(r.attachId, null);
    assert.equal(r.note.reason, 'identity_conflict');
    assert.deepEqual(r.note.conflicting_fields, ['name', 'father_name']);
    assert.equal(r.note.match, 'CNIC');
  }],
  ['extra word in name and father name ("Ali Raza" / "Muhammad Ali Raza"): same person, attach', async () => {
    const r = await checkDuplicateProfileForCv(
      { name: 'Ali Raza', father_name: 'Akram Butt', cnic: '35202-1234567-1' },
      { findDuplicates: lookup([{ id: 'c6', status: 'Applied', name: 'Muhammad Ali Raza', father_name: 'Muhammad Akram Butt', matchReason: 'CNIC' }]), conflictReasons },
    );
    assert.equal(r.attachId, 'c6', JSON.stringify(r.note));
  }],
  ['word rule: added/dropped words count, titles alone do not', async () => {
    const same = (a: string, b: string) => CandidateMatcher.namesShareAllWords(a, b);
    assert.equal(same('ali raza', 'muhammad ali raza'), true);
    assert.equal(same('muhammad ali raza', 'ali raza'), true);
    assert.equal(same('muhammad khan', 'muhammad imran khan'), false, 'only a title and a common family name shared');
    assert.equal(same('raza', 'muhammad ali raza'), false, 'one word is not enough');
    assert.equal(same('bilal hussain', 'muhammad ali raza'), false);
  }],
  ['different person with the same ID still stays in review', async () => {
    const r = await checkDuplicateProfileForCv(
      { name: 'Bilal Hussain', father_name: 'Ghulam Rasool', date_of_birth: '1995-03-02', passport: 'AB1234567' },
      { findDuplicates: lookup([{ id: 'c7', status: 'Applied', name: 'Muhammad Ali Raza', father_name: 'Muhammad Akram Butt', date_of_birth: '1990-01-01', matchReason: 'Passport' }]), conflictReasons },
    );
    assert.equal(r.attachId, null);
    assert.deepEqual(r.note.conflicting_fields, ['name', 'father_name', 'date_of_birth']);
  }],
  ['deleted profile: review, never attach', async () => {
    const r = await checkDuplicateProfileForCv(
      { name: 'Muhammad Asif', passport: 'AB1234567' },
      { findDuplicates: lookup([{ id: 'c3', status: 'Deleted', name: 'Muhammad Asif', matchReason: 'Passport' }]), conflictReasons },
    );
    assert.equal(r.attachId, null);
    assert.equal(r.note.reason, 'deleted_profile');
  }],
  ['several profiles share the ID: review', async () => {
    const r = await checkDuplicateProfileForCv(
      { name: 'Muhammad Asif', passport: 'AB1234567' },
      { findDuplicates: lookup([{ id: 'c4', status: 'Applied', matchReason: 'Passport' }, { id: 'c5', status: 'Applied', matchReason: 'Passport' }]), conflictReasons },
    );
    assert.equal(r.attachId, null);
    assert.equal(r.note.reason, 'several_profiles');
    assert.deepEqual(r.note.candidate_ids, ['c4', 'c5']);
  }],
  ['no ID number in the CV: no lookup', async () => {
    let called = false;
    const r = await checkDuplicateProfileForCv({ name: 'X', passport: 'N/A' }, { findDuplicates: async () => { called = true; return []; }, conflictReasons });
    assert.equal(called, false);
    assert.equal(r.note.reason, 'no_duplicate');
  }],
  ['lookup error: nothing attached', async () => {
    const r = await checkDuplicateProfileForCv({ passport: 'AB1234567' }, { findDuplicates: async () => { throw new Error('db down'); }, conflictReasons });
    assert.equal(r.attachId, null);
  }],
];

(async () => {
  let failed = 0;
  for (const [name, fn] of cases) {
    try {
      await fn();
    } catch (err) {
      failed++;
      console.log(`- ${name}\n  ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  console.log('Duplicate profile check (offline)');
  console.log(`Tests: ${cases.length}  Passed: ${cases.length - failed}  Failed: ${failed}`);
  if (failed) process.exitCode = 1;
})();
