import { describe, expect, it } from 'vitest';
import { isAdultText } from '../../../src/application/translation/run-translation';

describe('isAdultText (content-shield sexual category)', () => {
  it('flags explicit English sexual text', async () => {
    await expect(isAdultText('They fucked all night on the hayloft.')).resolves.toBe(true);
  });

  it('does not flag innocent romantic or clinical text', async () => {
    await expect(isAdultText('He held her hand and said he loved her under the starry sky.')).resolves.toBe(false);
    await expect(isAdultText("The doctor examined the patient's genitals and prescribed medicine.")).resolves.toBe(false);
  });

  it('ignores non-sexual categories (lgbtq / general profanity)', async () => {
    await expect(isAdultText('The gay knight entered the tavern.')).resolves.toBe(false);
    await expect(isAdultText('这把剑他妈的太重了！')).resolves.toBe(false);
  });

  it('returns false for empty text', async () => {
    await expect(isAdultText('')).resolves.toBe(false);
  });
});
