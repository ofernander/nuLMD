// Release dates sent to Lidarr are always a full YYYY-MM-DD, which is all Lidarr can parse
const formatter = require('../server/lib/lidarr');

test.each([
  [null, '0001-01-01'],
  ['', '0001-01-01'],
  ['2010', '2010-01-01'],
  ['2010-04', '2010-04-01'],
  ['2010-04-23', '2010-04-23'],
  ['2010-04-23T00:00:00Z', '2010-04-23'],
])('%s becomes %s, as before', (raw, full) => {
  expect(formatter._fullReleaseDate(raw)).toBe(full);
});

test.each([
  ['2002-??-10', '2002-01-01'],
  ['2002-??', '2002-01-01'],
  ['2002-??-??', '2002-01-01'],
  ['2002-05-??', '2002-05-01'],
  ['????-05-10', '0001-01-01'],
  ['????', '0001-01-01'],
  ['not a date', '0001-01-01'],
])('a date with an unknown part, %s, becomes %s', (raw, full) => {
  expect(formatter._fullReleaseDate(raw)).toBe(full);
});
