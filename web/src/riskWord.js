// The word that unlocks a dangerous request is the one of the interface's
// language, written in any case. Pure.
export const typedWord = (typed, word, lang) => {
  const same = (s) => String(s).normalize('NFC').trim().toLocaleUpperCase(lang);
  return same(word) !== '' && same(typed) === same(word);
};
