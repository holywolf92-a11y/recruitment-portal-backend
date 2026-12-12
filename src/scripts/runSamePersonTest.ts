/**
 * Offline test for "one person, one profile" (samePersonProfile), the create lock and the
 * CV Inbox repeat marker. Run: npm run test:same-person
 */
import assert from 'node:assert/strict';
import { planMergeFields } from '../utils/mergeFields';
import { findSamePersonProfile, holdsOtherPeople, isDifferentPerson, isInventedProfile, isPlaceholderName, isSamePerson, phoneKey, pickBestProfile, pickSiblingProfile, type PersonDetails, type ProfileRow } from '../services/samePersonProfile';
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
  ['same email, clearly another person: never put on that profile', () => {
    const differ = (person: PersonDetails, over: Partial<ProfileRow>) => isDifferentPerson(person, row(over));
    const tariq = { name: 'Abdul Tariq', father_name: 'Ghulam Shabbir', date_of_birth: '1974-01-04', cnic_normalized: '3710502472839' };
    assert.equal(differ({ name: 'Imran Hussain', fatherName: 'Muhammad Bashir', dateOfBirth: '1983-03-03' }, tariq), true);
    assert.equal(differ({ name: 'Imran Hussain', dateOfBirth: '1983-03-03' }, tariq), true, 'one difference is enough when no name word is shared');
    assert.equal(differ({ name: 'Imran Hussain' }, tariq), false, 'a name alone proves nothing: it may be misread');
    assert.equal(differ({ name: 'Muhammad Tariq Mehmood', dateOfBirth: '1983-03-03' }, tariq), false, 'shared word: one difference is not enough');
    assert.equal(differ({ name: 'Muhammad Tariq Mehmood', dateOfBirth: '1983-03-03', fatherName: 'Akram Butt' }, tariq), true);
    assert.equal(differ({ name: 'Muhammad Khalid', dateOfBirth: '1983-03-03' }, { name: 'Muhammad Imran', date_of_birth: '1982-04-05' }), true, '"Muhammad" is not a shared name');
    assert.equal(differ({ name: 'Tariq Abdul', dateOfBirth: '1983-03-03', fatherName: 'Akram Butt' }, tariq), false, 'the same name is the same person here');
    assert.equal(differ({ name: 'Elnur Gahramanov', dateOfBirth: '1990-06-08' }, { name: 'Unknown', date_of_birth: '2004-02-15' }), true);
    assert.equal(differ({ name: 'Elnur Gahramanov' }, { name: 'Unknown' }), false, 'a nameless profile gets its name');
    assert.equal(differ({ name: null, dateOfBirth: '1990-06-08' }, tariq), false, 'a CV without a name stays with the profile');
    assert.equal(differ({ name: 'ach731325', dateOfBirth: '1990-06-08' }, tariq), false, 'a user name is not a name');
    assert.equal(differ({ name: 'Imran Hussain', dateOfBirth: '1974-04-01' }, tariq), false, 'day and month swapped');
    const abrar = { name: '\u0627\u0628\u0631\u0627\u0631 \u0644\u062d\u0633\u0646', father_name: '\u0639\u0628\u062f' };
    assert.equal(differ({ name: abrar.name, fatherName: abrar.father_name, dateOfBirth: '1990-06-08' }, { ...abrar, date_of_birth: '1992-01-05' }), false, 'the same name in Arabic script');
    assert.equal(differ({ name: 'Abrar Ul Hassan', dateOfBirth: '1990-06-08' }, { ...abrar, date_of_birth: '1992-01-05' }), false, 'two scripts cannot be compared');
  }],
  ['a CV fills empty fields only: saved CNIC and passport stay, a word saved as passport is replaced', async () => {
    const saved: Record<string, any> = {
      id: 'p1', name: 'Abdul Tariq', email: null, phone: null, religion: null, cnic_normalized: '3710502472839', passport_normalized: 'E58671470', field_sources: {},
    };
    const incoming = { name: 'Imran Hussain', cnic: '37105-0230870-5', passport: 'AB9876543', email: 'shared@mail.com', phone: '03345642425' };
    const enrich = async (profile: Record<string, any>, emailTaken = false) => {
      const writes: Record<string, any>[] = [];
      const realFetch = globalThis.fetch;
      process.env.SUPABASE_URL ||= 'http://localhost:1';
      process.env.SUPABASE_SERVICE_ROLE_KEY ||= 'test';
      globalThis.fetch = (async (url: any, init: any) => {
        const reply = (status: number, body: unknown) => new Response(status === 204 ? null : JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
        if (!String(url).includes('/candidates')) return reply(201, []);
        if (init?.method !== 'PATCH') return reply(200, [profile]);
        const body = JSON.parse(init.body);
        writes.push(body);
        return emailTaken && body.email
          ? reply(409, { code: '23505', message: 'duplicate key value violates unique constraint "candidates_email_unique_active"' })
          : reply(204, null);
      }) as typeof fetch;
      try {
        const { enrichCandidateData } = await import('../services/progressiveDataCompletionService');
        return { writes, result: await enrichCandidateData('p1', incoming, 'cv') };
      } finally {
        globalThis.fetch = realFetch;
      }
    };
    const kept = await enrich(saved);
    assert.equal('cnic_normalized' in kept.writes[0], false, 'saved CNIC must stay');
    assert.equal('passport_normalized' in kept.writes[0], false, 'saved passport must stay');
    assert.equal(kept.writes[0].phone, '+923345642425');
    const empty = await enrich({ ...saved, cnic_normalized: null, passport_normalized: 'AVAILABLE' });
    assert.equal(empty.writes[0].cnic_normalized, '3710502308705');
    assert.equal(empty.writes[0].passport_normalized, 'AB9876543');
    const taken = await enrich(saved, true);
    assert.equal(taken.writes.length, 2, 'the rest is saved when the email belongs to another profile');
    assert.equal('email' in taken.writes[1], false);
    assert.equal(taken.writes[1].phone, '+923345642425');
    assert.equal(taken.result.updated.includes('email'), false);
  }],
  ['a similar name and father name is not enough: every word must be the same name', async () => {
    const find = async (person: Record<string, any>, profile: Partial<ProfileRow>) => {
      const realFetch = globalThis.fetch;
      process.env.SUPABASE_URL ||= 'http://localhost:1';
      process.env.SUPABASE_SERVICE_ROLE_KEY ||= 'test';
      globalThis.fetch = (async () => new Response(JSON.stringify([row({ phone: null, ...profile })]), { status: 200, headers: { 'content-type': 'application/json' } })) as typeof fetch;
      try {
        const { findExistingCandidate } = await import('../services/progressiveDataCompletionService');
        return await findExistingCandidate(person);
      } finally {
        globalThis.fetch = realFetch;
      }
    };
    assert.equal(await find({ name: 'Ghulam Abbas', father_name: 'Muhammad Ismail' }, { name: 'Ghulam Jaffar', father_name: 'Muhammad Riaz' }), null);
    assert.equal(await find({ name: 'Muhammad Azeem Iqbal', father_name: 'Muhammad Iqbal' }, { name: 'MUHAMMAD SHAHEEN KAMAL', father_name: 'Muhammad Kamal' }), null);
    assert.equal(await find({ name: 'Muhammad Asif', date_of_birth: '1990-01-01' }, { name: 'Muhammad Arshad', date_of_birth: '1990-01-01' }), null);
    assert.equal(await find({ name: 'Waheed Akhter', father_name: 'Abdul Rasheed' }, { name: 'Wahid Akhtar', father_name: 'Abdul Rashid' }), 'p1', 'another spelling is still the same person');
    assert.equal(await find({ name: 'Mohammed Kashif', date_of_birth: '1990-06-08' }, { name: 'Muhammad Kashif', date_of_birth: '1990-06-08' }), 'p1');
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
