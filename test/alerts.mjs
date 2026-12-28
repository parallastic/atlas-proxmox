import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate as settle } from 'node:timers/promises';
import { createAlerts } from '../src/alerts.mjs';

function fixture(env = {}) {
  let clock = 10_000_000;
  const sent = [];
  const alerts = createAlerts(env, {
    now: () => clock, post: async (url, opts) => { sent.push({url, opts}); return { ok: true }; },
    mail: async (to, message) => { sent.push({to, message}); },
  });
  return { alerts, sent, advance(ms) { clock += ms; }, status: () => alerts.status(['lab-a','lab-b']),
    task: (id, extra) => ({node:'lab-a', upid:id, type:'vzdump', endtime:clock / 1000, status:'failed: private host', ...extra}) };
}
test('no default outbound delivery and no backfill for old tasks, warnings or successful backups', async () => {
  const { alerts, sent, status, task } = fixture();
  alerts.tasks([task('old',{endtime:100}),task('ok',{status:'OK'}),task('warning',{status:'WARNINGS: 2'}),task('now',{endtime:null})]);
  assert.equal(status().recent.length,0);
  alerts.resources([{ node:'lab-a',type:'node',status:'offline' }]);
  assert.equal(status().recent.length,0);
  alerts.tasks([task('1'),task('2')]);
  assert.equal(status().recent.length,1);
  assert.match(status().recent[0].message,/backup/);
  assert.equal(alerts.status(['lab-b']).recent.length,0);
  await settle();
  assert.deepEqual(sent,[]);
});
test('alerts omit names and raw errors, refuse redirects and coalesce repeated outages', async () => {
  const { alerts, sent, advance, task, status } = fixture({ ATLAS_ALERT_WEBHOOK:'https://example.test/secret', ATLAS_ALERT_EMAIL:'owner@example.test' });
  alerts.tasks([task('sensitive')]);
  await settle();
  assert.equal(sent.length,2);
  assert.equal(sent[0].opts.redirect,'error');
  assert.ok(sent[0].opts.signal);
  assert.doesNotMatch(sent[0].opts.body + sent[1].message,/private|lab-a|sensitive/);
  assert.doesNotMatch(JSON.stringify(status()),/private|example|secret|sensitive/);
  alerts.packages({node:'lab-b', state:'unknown'});
  assert.ok(status().recent[0].throttled);
  advance(12000);
  for (const state of ['online','offline','offline','online','offline'])
    alerts.resources([{node:'lab-a', type:'node', status:state}]);
  await settle();
  assert.equal(sent.length,4);
  assert.match(sent[2].opts.body,/offline/);
  assert.equal(status().delivery.email,'Delivered');
});
test('pause applies to only one node, expires, and suppressed operations are never replayed', async () => {
  const { alerts, sent, advance, task, status } = fixture({ ATLAS_ALERT_EMAIL:'owner@example.test' });
  alerts.maintenance('lab-a',15);
  const job = task('1');
  alerts.tasks([job]);
  alerts.packages({node:'lab-a',state:'failed'});
  alerts.packages({node:'lab-b',state:'failed'});
  await settle();
  assert.equal(sent.length,1);
  assert.ok(status().nodes[0].until);
  advance(900001);
  alerts.tasks([job,task('2')]);
  await settle();
  assert.equal(status().nodes[0].until,0);
  assert.equal(sent.length,2);
  alerts.maintenance('lab-a',60);
  alerts.maintenance('lab-a',0);
  assert.equal(status().nodes[0].until,0);
});
test('invalid destinations and errors never leak delivery details or break Atlas', async () => {
  for (const address of ['http://bad.invalid','https://user:pass@bad.invalid','file:///tmp/foo']) {
    const { alerts, status, sent } = fixture({ ATLAS_ALERT_WEBHOOK:address, ATLAS_ALERT_EMAIL:'x@example.test\nCc: test' });
    alerts.packages({node:'lab-a', state:'failed'});
    await settle();
    assert.match(status().delivery.webhook,/Invalid/);
    assert.match(status().delivery.email,/Invalid/);
    assert.equal(sent.length,0);
  }
  const fail = () => { throw Error('secret'); };
  const alerts = createAlerts({ATLAS_ALERT_WEBHOOK:'https://example.test/secret', ATLAS_ALERT_EMAIL:'t@example.test'},{post:fail,mail:fail});
  alerts.packages({node:'lab-a',state:'failed'});
  await settle();
  const status = alerts.status(['lab-a']);
  assert.deepEqual(status.delivery,{email:'Delivery failed',webhook:'Delivery failed'});
  assert.doesNotMatch(JSON.stringify(status),/secret/);
});
