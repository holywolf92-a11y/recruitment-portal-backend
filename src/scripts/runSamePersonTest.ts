/**
 * Offline test for "one person, one profile" (samePersonProfile), the create lock and the
 * CV Inbox repeat marker. Run: npm run test:same-person
 */
import assert from 'node:assert/strict';
import { planMergeFields } from '../utils/mergeFields';
import { findSamePersonProfile, holdsOtherPeople, isInventedProfile, isPlaceholderName, isSamePerson, phoneKey, pickBestProfile, pickSiblingProfile, type PersonDetails, type ProfileRow } from '../services/samePersonProfile';
import { onlyEmptyFields } from '../services/extractionService';
import { withCandidateMatchLock } from '../utils/candidateMatchLock';
import { toCnicDigits, toPassportNumber } from '../utils/identityNumbers';
import { cleanParsedCandidate } from '../utils/parsedCvCleanup';
import { findCvRepeats, type CvEntry } from '../utils/cvInboxRepeats';

const row = (over: Partial<ProfileRow> = {}): ProfileRow => ({
  id: 'p1', name: 'Muhammad Ali Raza', father_name: null, phone: '+923001234567', email: null, date_of_birth: null,
  cnic_normalized: null, passport_normalized: null, user_id: null, created_at: '2026-11-01T00:00:00Z', ...over,
});
const entry = (id: string, person: string | null, day: number, over: Partial<CvEntry> = {}): CvEntry => ({
  id, candidate_id: person, linked_candidate_id: null, sha256: id, created_at: `2026-12-0${day}T10:00:00Z`, ...over,
});
const same = (person: PersonDetails, over: Partial<ProfileRow> = {}) => isSamePerson(person, row(over));

class FakeRedis {
  value: string | null = null;
  async set(_k: string, v: string): Promise<string | null> { if (this.value) return null; this.value = v; return 'OK'; }
  async eval(_s: string, _n: number, _k: string, v: string) { if (this.value === v) this.value = null; return 1; }
}

const cases: Array<[string, () => void | Promise<void>]> = [
  ['same phone in any format', () => {
    for (const phone of ['03001234567', '923001234567', '+92 300 1234567', '0092-300-1234567']) assert.equal(same({ name: 'Ali Raza', phone }), 'phone', phone);
    assert.equal(phoneKey('12345'), null);
  }],
  ['same phone, another name (agent or family phone): different people', () => {
    assert.equal(same({ name: 'Bilal Hussain', phone: '03001234567' }), null);
  }],
  ['same email', () => {
    assert.equal(same({ name: 'Ali Raza', email: 'ALI@mail.com ' }, { phone: null, email: 'ali@mail.com' }), 'email');
  }],
  ['name alone is never enough', () => {
    assert.equal(same({ name: 'Muhammad Ali Raza' }), null);
    assert.equal(same({ name: 'Muhammad Ali Raza', phone: '03009999999' }), null);
  }],
  ['same phone and name, but father and birth date both differ', () => {
    const other = { father_name: 'Ghulam Rasool', date_of_birth: '1990-05-05' };
    assert.equal(same({ name: 'Ali Raza', phone: '03001234567', fatherName: 'Akram Butt', dateOfBirth: '1985-02-03' }, other), null);
    assert.equal(same({ name: 'Ali Raza', phone: '03001234567', fatherName: 'Ghulam Rasool', dateOfBirth: '1985-02-03' }, other), 'phone');
  }],
  ['CNIC: clearly different blocks, a misread digit does not', () => {
    const p = { name: 'Ali Raza', phone: '03001234567' };
    assert.equal(same({ ...p, cnic: '35202-1234567-1' }, { cnic_normalized: '4210198765432' }), null);
    assert.equal(same({ ...p, cnic: '35202-1234567-1' }, { cnic_normalized: '3520212345679' }), 'phone');
  }],
  ['birth date needs a full name and no father conflict', () => {
    const by = { phone: null, date_of_birth: '1990-05-05' };
    assert.equal(same({ name: 'Muhammad Ali Raza', dateOfBirth: '1990-05-05' }, by), 'date_of_birth');
    assert.equal(same({ name: 'Raza', dateOfBirth: '1990-05-05' }, { ...by, name: 'Raza' }), null);
    assert.equal(same({ name: 'Muhammad Ali Raza', dateOfBirth: '1990-05-05', fatherName: 'Akram Butt' }, { ...by, father_name: 'Ghulam Rasool' }), null);
  }],
  ['birth date with father unknown: another passport or 1 January blocks', () => {
    const p = { name: 'Muhammad Ali Raza', dateOfBirth: '1990-05-05', passport: 'AB1234567' };
    assert.equal(same(p, { phone: null, date_of_birth: '1990-05-05', passport_normalized: 'ZK7654321' }), null);
    assert.equal(same(p, { phone: null, date_of_birth: '1990-05-05', passport_normalized: 'AB1234561' }), 'date_of_birth');
    assert.equal(same({ name: 'Muhammad Ali Raza', dateOfBirth: '1990-01-01' }, { phone: null, date_of_birth: '1990-01-01' }), null);
  }],
  ['placeholder and test names never match', () => {
    for (const name of ['Unknown', 'John Doe', 'Test User', 'Candidate Name', 'WhatsApp Document wamid.1']) {
      assert.equal(isPlaceholderName(name), true, name);
      assert.equal(same({ name, phone: '03001234567' }, { name }), null, name);
    }
    assert.equal(isPlaceholderName('Muhammad Ali Raza'), false);
  }],
  ['several profiles: login first, then ID number, then oldest', () => {
    const a = row({ id: 'old' });
    const b = row({ id: 'id', cnic_normalized: '3520212345671', created_at: '2026-11-05T00:00:00Z' });
    const c = row({ id: 'login', user_id: 'u', created_at: '2026-11-09T00:00:00Z' });
    assert.equal(pickBestProfile([a, b, c])?.id, 'login');
    assert.equal(pickBestProfile([a, b])?.id, 'id');
    assert.equal(pickBestProfile([row({ id: 'new', created_at: '2026-11-20T00:00:00Z' }), a])?.id, 'old');
  }],
  ['lookup error or no name: nobody found, registration goes on', async () => {
    assert.equal(await findSamePersonProfile({ name: 'Ali Raza', phone: '03001234567' }, async () => { throw new Error('db down'); }), null);
    assert.equal(await findSamePersonProfile({ name: ' ', phone: '03001234567' }, async () => [row()]), null);
    assert.equal((await findSamePersonProfile({ name: 'Ali Raza', phone: '03001234567' }, async () => [row()]))?.id, 'p1');
  }],
  ['only empty fields are filled', () => {
    assert.deepEqual(
      onlyEmptyFields({ position: 'Welder', skills: null, address: '' }, { position: 'Driver', skills: 'MIG', address: 'Lahore', languages: 'Urdu', nationality: undefined }),
      { skills: 'MIG', address: 'Lahore' },
    );
  }],
  ['two files at the same moment create one profile', async () => {
    const redis = new FakeRedis();
    const profiles: string[] = [];
    const findOrCreate = () => withCandidateMatchLock(async () => {
      if (profiles.length) return profiles[0];
      await new Promise((r) => setTimeout(r, 50));
      profiles.push(`c${profiles.length + 1}`);
      return profiles[profiles.length - 1];
    }, redis as any);
    assert.deepEqual(await Promise.all([findOrCreate(), findOrCreate(), findOrCreate()]), ['c1', 'c1', 'c1']);
    assert.equal(redis.value, null, 'lock released');
  }],
  ['Redis down: the work still runs; an error inside it releases the lock', async () => {
    const broken = { set: async () => { throw new Error('down'); }, eval: async () => 0 };
    assert.equal(await withCandidateMatchLock(async () => 'done', broken as any), 'done');
    const redis = new FakeRedis();
    await assert.rejects(withCandidateMatchLock(async () => { throw new Error('insert failed'); }, redis as any), /insert failed/);
    assert.equal(redis.value, null);
  }],
  ['words and sample numbers are not passport or CNIC numbers', () => {
    for (const v of ['Available', 'VALID', 'Valid Pakistani Passport', 'Valid until 2028', 'VALID UNIT 2029 5 YEARS VALID', 'in process', 'null', 'A123456789', 'AB1234567', '', null]) {
      assert.equal(toPassportNumber(v), null, String(v));
    }
    for (const v of ['BH5165012', 'ek 1234890', 'N8765432', 'C01X00T47', 'CX191 793']) assert.equal(toPassportNumber(v), v.toUpperCase());
    assert.equal(toCnicDigits('35202-7654321-1'), '3520276543211');
    assert.equal(toCnicDigits('12345-1234567-1'), null);
    assert.equal(toCnicDigits('3520-12'), null);
  }],
  ['made-up people and instruction text are removed, real data stays', () => {
    assert.deepEqual(cleanParsedCandidate({ full_name: 'John Doe', phone: '123-456-7890', passport: 'A123456789', skills: ['x'], raw_text: 't' }), { raw_text: 't' });
    assert.deepEqual(
      cleanParsedCandidate({ full_name: "string (the candidate's real name)", phone: '+92 300 1234567', email: 'null', passport: 'Available', cnic: 'string or null (Pakistani CNIC)', skills: ['Welding', 'string'], experience_years: 4, position: 'String Trimmer Operator' }),
      { full_name: null, phone: '+92 300 1234567', email: null, passport: null, cnic: null, skills: ['Welding'], experience_years: 4, position: 'String Trimmer Operator' },
    );
    assert.deepEqual(cleanParsedCandidate(null), {});
  }],
  ['profiles that collected other people', () => {
    assert.equal(holdsOtherPeople({ name: 'John Doe', passport_normalized: null }), true);
    assert.equal(holdsOtherPeople({ name: 'string', passport_normalized: null }), true);
    assert.equal(holdsOtherPeople({ name: 'Zaid Ilyas', passport_normalized: 'AVAILABLE' }), true);
    assert.equal(holdsOtherPeople({ name: 'Zaid Ilyas', passport_normalized: 'BH5165012' }), false);
    assert.equal(holdsOtherPeople({ name: 'Zaid Ilyas', passport_normalized: null }), false);
  }],
  ['several CVs in one email: each person keeps their own profile', () => {
    const ali = { name: 'Ali Raza', passport_normalized: null };
    const bilal = { name: 'Bilal Hussain', passport_normalized: null };
    const unknown = { name: 'Unknown', passport_normalized: null };
    const john = { name: 'John Doe', passport_normalized: null };
    assert.equal(pickSiblingProfile('Muhammad Bilal Hussain', [ali, bilal]), bilal);
    assert.equal(pickSiblingProfile('Kamran Akmal', [ali, bilal]), null);
    assert.equal(pickSiblingProfile('Kamran Akmal', [unknown], true), unknown, 'the only CV joins the nameless profile');
    assert.equal(pickSiblingProfile('Kamran Akmal', [unknown]), null, 'several CVs: never share a nameless profile');
    assert.equal(pickSiblingProfile(null, [john, ali]), ali);
    assert.equal(pickSiblingProfile(null, [john]), null);
    assert.equal(pickSiblingProfile('Kamran Akmal', []), null);
    assert.equal(isInventedProfile({ name: "string (the candidate's real name" }), true);
    assert.equal(isInventedProfile({ name: 'John Doerr' }), false);
  }],
  ['merging: the kept profile only takes what it is missing', () => {
    const photo = { profile_photo_url: 'a', profile_photo_bucket: 'b', profile_photo_path: 'c' };
    const winner = { name: 'Ali', phone: '+923001112223', email: null, passport_normalized: 'AVAILABLE', education: '[]', cv_received: true, field_sources: { phone: { source: 'manual' } } };
    const loser = { name: 'Ali', phone: '+923009998887', email: 'ali@x.pk', passport_normalized: 'AB9876543', cnic_normalized: '1234', education: 'Matric', passport_received: true, religion: 'Islam', ...photo, field_sources: { email: { source: 'cv' } } };
    const plan = planMergeFields(winner, loser);
    assert.deepEqual(plan.updates, { passport_normalized: 'AB9876543', email: 'ali@x.pk', education: 'Matric', ...photo });
    assert.equal(plan.extras.passport_received, true);
    assert.equal(plan.extras.religion, 'Islam');
    assert.deepEqual(plan.extras.field_sources, { phone: { source: 'manual' }, email: { source: 'cv' } });
    assert.deepEqual(planMergeFields(loser, loser), { updates: {}, extras: {} });
    assert.deepEqual(Object.keys(planMergeFields({ ...winner, profile_photo_path: 'own' }, loser).updates).filter((f) => f.startsWith('profile_photo')), []);
  }],
  ['CV Inbox: later CVs of one person are repeats; passports and unlinked files are not', () => {
    const r = findCvRepeats([
      entry('a', 'p1', 1), entry('b', 'p1', 2, { sha256: 'a' }), entry('c', null, 3, { linked_candidate_id: 'p1' }), entry('c', null, 3, { linked_candidate_id: 'p1' }),
      entry('d', 'p2', 1), entry('e', 'p2', 2, { document_type: 'passport' }), entry('f', null, 1), entry('g', null, 2),
    ]);
    assert.deepEqual([...r.keys()].sort(), ['a', 'b', 'c']);
    assert.deepEqual([r.get('a')!.isRepeat, r.get('b')!.isRepeat, r.get('c')!.isRepeat], [false, true, true]);
    assert.deepEqual([r.get('b')!.sameFileAsEarlier, r.get('c')!.sameFileAsEarlier], [true, false]);
    assert.deepEqual([r.get('b')!.isLatest, r.get('c')!.isLatest, r.get('c')!.timesReceived], [false, true, 3]);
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
  console.log('Same person check (offline)');
  console.log(`Tests: ${cases.length}  Passed: ${cases.length - failed}  Failed: ${failed}`);
  process.exit(failed ? 1 : 0);
})();
