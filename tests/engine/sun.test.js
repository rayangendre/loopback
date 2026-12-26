import test from 'node:test';
import assert from 'node:assert/strict';
import {sunset} from '../../src/sun.js';

const mins = (d) => { const p = new Intl.DateTimeFormat('en-US', {timeZone: 'America/Los_Angeles', hour: '2-digit', minute: '2-digit', hour12: false}).format(d).split(':'); return +p[0] * 60 + +p[1]; };

test('San Francisco sunsets are within 4 minutes of the almanac', () => {
  // Published times: 4:56 pm on 26 December, 8:35 pm on 21 June.
  assert.ok(Math.abs(mins(sunset(new Date(2026, 11, 26), 37.7749, -122.4194)) - (16 * 60 + 56)) <= 4);
  assert.ok(Math.abs(mins(sunset(new Date(2026, 5, 21), 37.7749, -122.4194)) - (20 * 60 + 35)) <= 4);
});

test('no sunset in the polar summer', () => assert.equal(sunset(new Date(2026, 5, 21), 78, 15), null));
