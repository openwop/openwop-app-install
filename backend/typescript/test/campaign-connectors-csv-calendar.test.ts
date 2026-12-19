/** Calendar rejection through the real CSV parse → autodetect → row validation path.
 * Prospective sensitivity: the old shape/range-only parser imports impossible
 * dates; disabling either calendar guard or the century rule must break these cases.
 */
import { describe, expect, it } from 'vitest';
import { parseCsv, autodetectMapping, mapAndValidate } from '../src/features/campaign-connectors/csvImport.js';

function importRows(csv: string, today = '2026-12-31') {
  const { headers, rows } = parseCsv(csv);
  return mapAndValidate(headers, rows, autodetectMapping(headers), 'google', today);
}
const badDate = (row: number) => ({ row, severity: 'error', message: 'Missing or unparseable date.' });

describe('campaign CSV calendar dates', () => {
  it('rejects the impossible February row from the reported export while retaining its valid spend', () => {
    const result = importRows([
      'platform,campaign,date,cost,impressions,clicks,conversions,revenue,currency',
      'google,qa20261120-calendar-valid,2026-11-19,7,100,10,0,0,USD',
      'google,qa20261120-calendar-invalid,2026-02-30,13,100,10,0,0,USD',
    ].join('\n'), '2026-11-20');
    expect(result.records.map(({ campaignName, date, spend }) => ({ campaignName, date, spend }))).toEqual([
      { campaignName: 'qa20261120-calendar-valid', date: '2026-11-19', spend: 7 },
    ]);
    expect(result.issues).toEqual([badDate(3)]);
  });

  it.each([
    ['2026-04-31', '2026-04-30'], // 30-day month
    ['2026-01-32', '2026-01-31'], // 31-day month
    ['2026-00-10', '2026-01-10'], // lower month boundary
    ['2026-13-10', '2026-12-10'], // upper month boundary
    ['2026-01-00', '2026-01-01'], // lower day boundary
    ['1900-02-29', '1900-02-28'], // divisible by 100, not by 400
    ['2000-02-30', '2000-02-29'], // divisible by 400: leap day survives
    ['2025-02-29', '2024-02-29'], // ordinary leap/non-leap years
  ])('rejects ISO %s and retains calendar boundary %s', (invalid, valid) => {
    const result = importRows(`date,campaign,cost\n${invalid},invalid,13\n${valid},valid,7`);
    expect(result.records.map(({ campaignName, date, spend }) => ({ campaignName, date, spend }))).toEqual([
      { campaignName: 'valid', date: valid, spend: 7 },
    ]);
    expect(result.issues).toEqual([badDate(2)]);
  });

  it.each([
    { invalid: '02/29/1900', valid: '02/28/1900', iso: '1900-02-28', swapped: false },
    { invalid: '2.30.2000', valid: '2.29.2000', iso: '2000-02-29', swapped: false },
    { invalid: '31/04/26', valid: '30/04/26', iso: '2026-04-30', swapped: true },
    { invalid: '29.02.25', valid: '29.02.24', iso: '2024-02-29', swapped: true },
  ])('validates normalized $valid alongside invalid $invalid', ({ invalid, valid, iso, swapped }) => {
    const result = importRows(`date,campaign,cost\n${invalid},invalid,13\n${valid},valid,7`);
    expect(result.records.map(({ campaignName, date, spend }) => ({ campaignName, date, spend }))).toEqual([
      { campaignName: 'valid', date: iso, spend: 7 },
    ]);
    expect(result.issues).toEqual([
      badDate(2),
      ...(swapped ? [{ row: 0, severity: 'warning', message: '1 date(s) had a first component over 12 and were read as DD/MM.' }] : []),
    ]);
  });

  it('retains timestamp-prefix dates and rejects an impossible prefix without normalizing its rollover', () => {
    const result = importRows([
      'date,campaign,cost',
      '2026-02-30T10:00:00Z,invalid,13',
      '2026-11-19T23:30:00-12:00,valid,7',
    ].join('\n'), '2026-11-20');
    expect(result.records.map(({ date, spend }) => ({ date, spend }))).toEqual([{ date: '2026-11-19', spend: 7 }]);
    expect(result.issues).toEqual([badDate(2)]);
  });

  it('preserves US assumptions, explicit DD swaps and one warning per format category', () => {
    const result = importRows([
      'date,campaign,cost',
      '11/12/2026,us-slash,1',
      '12.11.2026,us-dot,2',
      '13/11/2026,dd-slash,3',
      '30.04.2026,dd-dot,4',
      '02/02/2026,equal-components,5',
      '31/04/2026,invalid-swapped-day,13',
    ].join('\n'));
    expect(result.records.map(r => r.date)).toEqual(['2026-11-12', '2026-12-11', '2026-11-13', '2026-04-30', '2026-02-02']);
    expect(result.issues).toEqual([
      badDate(7),
      { row: 0, severity: 'warning', message: '2 date(s) were read as MM/DD (US format). If this export uses DD/MM, those rows landed on the wrong day.' },
      { row: 0, severity: 'warning', message: '2 date(s) had a first component over 12 and were read as DD/MM.' },
    ]);
  });

  it('keeps valid rows on both sides of a rejection and reports the parsed CSV row number', () => {
    const result = importRows('date,campaign,cost\r\n2026-04-30,"First\r\ncampaign",7\r\n\r\n2026-04-31,Bad,13\r\n2026-05-01,Last,5\r\n');
    expect(result.records.map(({ campaignName, date, spend }) => ({ campaignName, date, spend }))).toEqual([
      { campaignName: 'First\ncampaign', date: '2026-04-30', spend: 7 },
      { campaignName: 'Last', date: '2026-05-01', spend: 5 },
    ]);
    // Existing API: row numbers count nonempty parsed records plus the header,
    // not physical lines inside quoted cells or blank lines removed by parseCsv.
    expect(result.issues).toEqual([badDate(3)]);
  });

  it('distinguishes an impossible future prefix from a valid date rejected by the existing future rule', () => {
    const result = importRows('date,campaign,cost\n2027-02-30,impossible,13\n2027-02-28,future,11\n2026-11-19,valid,7', '2026-11-20');
    expect(result.records.map(({ campaignName, date, spend }) => ({ campaignName, date, spend }))).toEqual([
      { campaignName: 'valid', date: '2026-11-19', spend: 7 },
    ]);
    expect(result.issues).toEqual([badDate(2), { row: 3, severity: 'error', message: 'Date is in the future.' }]);
  });
});
