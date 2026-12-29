import assert from "node:assert/strict";
import { test } from "node:test";
import * as fc from "fast-check";
import "./setup.ts";
import { ageOn, formatCareerRange } from "../src/lib/person.ts";

// The career row is an honesty surface: an unknown end year must never read
// as "present", and a lone end year must not be dropped.

test("a closed range renders both years", () => {
  assert.equal(formatCareerRange(2009, 2015), "2009–2015");
});

test("an open end renders without claiming the person is still active", () => {
  assert.equal(formatCareerRange(2009), "2009–");
  assert.equal(formatCareerRange(2009, undefined), "2009–");
});

test("a lone end year renders with the start side open", () => {
  assert.equal(formatCareerRange(undefined, 2015), "–2015");
});

test("no published years, no career row", () => {
  assert.equal(formatCareerRange(), undefined);
  assert.equal(formatCareerRange(undefined, undefined), undefined);
});

// Age is shown only when the provider's accuracy settles it.

test("a day-accurate birth date gives the age, counting the birthday", () => {
  const today = new Date(2026, 10, 13); // 13 November 2026
  assert.equal(ageOn("1994-09-21", "day", today), 32);
  assert.equal(ageOn("1988-11-18", "day", today), 37);
  assert.equal(ageOn("1988-11-13", "day", today), 38);
});

test("a year-only date never claims an age, a month-only one not in its month", () => {
  const today = new Date(2026, 10, 13);
  assert.equal(ageOn("1994-01-01", "year", today), undefined);
  assert.equal(ageOn("1988-11-01", "month", today), undefined);
  assert.equal(ageOn("1988-03-01", "month", today), 38);
});

// Age 0 is a real age; 130 and up is not; a future date is no birth date.
test("age zero counts, and impossible ages return none", () => {
  const today = new Date(2026, 10, 13);
  assert.equal(ageOn("2026-01-13", "day", today), 0);
  assert.equal(ageOn("2030-01-01", "day", today), undefined);
  assert.equal(ageOn("1896-11-13", "day", today), undefined);
  assert.equal(ageOn("1890-01-01", "day", today), undefined);
});

test("a birthday later in the year still subtracts the pending year", () => {
  const today = new Date(2026, 10, 13);
  assert.equal(ageOn("1994-12-01", "day", today), 31);
});

test("unreadable date parts never produce an age", () => {
  const today = new Date(2026, 10, 13);
  assert.equal(ageOn("1994-x-01", "day", today), undefined);
  assert.equal(ageOn("1994-01-x", "day", today), undefined);
});

// Provider dates are untrusted wire data: whatever arrives, the age is
// either absent or a whole year count inside 0–129.
test("property: a defined age is always a whole year count inside 0–129", () => {
  fc.assert(
    fc.property(
      fc.nat({ max: 9999 }),
      fc.nat({ max: 15 }),
      fc.nat({ max: 40 }),
      (y, m, d) => {
        const iso = `${y}-${m}-${d}`;
        const age = ageOn(iso, "day", new Date(2026, 10, 13));
        if (age !== undefined)
          assert.ok(age >= 0 && age < 130, `age ${age} for ${iso}`);
      },
    ),
  );
});

test("property: non-numeric date parts never produce an age", () => {
  const junk = fc.constantFrom("x", "", "-", "0x", "1e", " 7");
  fc.assert(
    fc.property(
      fc.oneof(fc.nat({ max: 9999 }).map(String), junk),
      fc.oneof(fc.nat({ max: 99 }).map(String), junk),
      fc.oneof(fc.nat({ max: 99 }).map(String), junk),
      (a, b, c) => {
        const iso = `${a}-${b}-${c}`;
        const [y, m, d] = iso.split("-").map(Number);
        const age = ageOn(iso, "day", new Date(2026, 10, 13));
        if (!Number.isFinite(y) || !Number.isFinite(m) || !Number.isFinite(d))
          assert.equal(age, undefined, iso);
      },
    ),
  );
});
