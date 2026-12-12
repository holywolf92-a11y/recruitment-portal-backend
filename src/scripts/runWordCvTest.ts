/**
 * Offline test for Word CVs (see services/wordCv.ts); the parser is replaced by a stub.
 * Run: npm run test:word-cv
 */
import assert from 'node:assert/strict';
import { convertWordToPdf, isWordFile, pdfNameOf, UnreadableWordFileError } from '../services/wordCv';

const DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const pdf = Buffer.from('%PDF-1.7 test');
let calls = 0;
const answer = (status: number, body: unknown) => {
  calls = 0;
  (globalThis as any).fetch = async () => {
    calls++;
    return new Response(JSON.stringify(body), { status });
  };
};

const cases: Array<[string, () => Promise<void> | void]> = [
  ['Word files are recognised by name or type', () => {
    assert.ok(isWordFile('Ali CV.docx', null));
    assert.ok(isWordFile('Ali CV.DOC ', 'application/octet-stream'));
    assert.ok(isWordFile('Ali', DOCX));
    assert.ok(isWordFile(null, 'application/msword; charset=binary'));
  }],
  ['other files are not', () => {
    for (const [name, mime] of [['cv.pdf', 'application/pdf'], ['cv.pdf', DOCX], ['a.xlsx', 'application/vnd.ms-excel'], ['photo.jpg', 'image/jpeg'], [null, null]]) {
      assert.equal(isWordFile(name, mime), false, `${name} ${mime}`);
    }
  }],
  ['the PDF keeps the name', () => {
    assert.equal(pdfNameOf('Ali CV.docx'), 'Ali CV.pdf');
    assert.equal(pdfNameOf('1.142 KAMRAN.doc'), '1.142 KAMRAN.pdf');
    assert.equal(pdfNameOf('Ali'), 'Ali.pdf');
  }],
  ['a Word file comes back as a PDF', async () => {
    answer(200, { success: true, file_content: pdf.toString('base64') });
    assert.deepEqual(await convertWordToPdf(Buffer.from('PK word'), 'cv.docx'), pdf);
    assert.equal(calls, 1);
  }],
  ['a PDF that was renamed to .doc is used as it is', async () => {
    answer(500, {});
    assert.deepEqual(await convertWordToPdf(pdf, 'cv.doc'), pdf);
    assert.equal(calls, 0);
  }],
  ['a damaged file is final', async () => {
    answer(422, { detail: 'The Word file is damaged or password-protected' });
    await assert.rejects(convertWordToPdf(Buffer.from('x'), 'cv.doc'), (e: any) => e instanceof UnreadableWordFileError && /damaged/.test(e.message));
  }],
  ['a busy or restarting reader is tried again later', async () => {
    for (const [status, body] of [[502, {}], [404, { detail: 'Not Found' }], [200, { success: true, file_content: '' }]] as Array<[number, unknown]>) {
      answer(status, body);
      await assert.rejects(convertWordToPdf(Buffer.from('x'), 'cv.doc'), (e: any) => !(e instanceof UnreadableWordFileError));
    }
  }],
];

(async () => {
  let failed = 0;
  for (const [name, run] of cases) {
    try {
      await run();
      console.log(`PASS ${name}`);
    } catch (err) {
      failed++;
      console.error(`FAIL ${name}\n`, err);
    }
  }
  console.log(`Tests: ${cases.length}  Passed: ${cases.length - failed}  Failed: ${failed}`);
  process.exit(failed ? 1 : 0);
})();
