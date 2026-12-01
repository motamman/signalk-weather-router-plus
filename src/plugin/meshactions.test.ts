/**
 * The panel's per-mesh actions (meshactions.ts): one at a time, each from the list the one before it left; a save that
 * fails changes nothing; an action that finds the plugin stopped when its save returns does nothing more; close waits
 * for the action under way.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { NotStartedError } from './errors';
import { MeshActions } from './meshactions';
import { type MeshFormatChoice, meshSettingsPath } from './meshes';

/** A plugin's side of the actions: the list in use, every save as it was asked for, and what the manager was told. */
function fixture(format: MeshFormatChoice, start: string[]) {
  const state = {
    inUse: [...start],
    saves: [] as string[][],
    /** Each save waits here until released (in order), so a test can hold one open. */
    gates: [] as { release: () => void; fail: (e: Error) => void }[],
    manager: [] as string[],
  };
  const actions = new MeshActions<{ saved: string[] }>({
    current: () => ({ format, downloads: state.inUse }),
    save: (_f, downloads) => {
      state.saves.push(downloads);
      return new Promise((resolve, reject) => state.gates.push({ release: () => resolve({ saved: downloads }), fail: reject }));
    },
    apply: (saved, downloads) => {
      assert.deepEqual(saved.saved, downloads);
      state.inUse = downloads;
    },
    manager: {
      setDownloads: d => void state.manager.push(`list ${d.join(',')}`),
      redownload: n => void state.manager.push(`redownload ${n}`),
      request: n => void state.manager.push(`request ${n}`),
      cancel: n => {
        state.manager.push(`cancel ${n}`);
        return true;
      },
      refresh: async () => void state.manager.push('refresh'),
    },
    answer: () => ({ meshes: state.inUse.map(name => ({ name })) }),
  });
  /** Until the next save is waiting at its gate. */
  const saving = async (count: number): Promise<void> => {
    while (state.gates.length < count) await new Promise(r => setImmediate(r));
  };
  return { state, actions, saving };
}

test('two actions at once: the second builds on the list the first left, and both are saved and in use', async () => {
  const { state, actions, saving } = fixture('v2', ['01CGD']);
  const a = actions.run('05CGD', 'download');
  const b = actions.run('07CGD', 'download');
  await saving(1);
  assert.deepEqual(state.saves, [['01CGD', '05CGD']], 'the second has not started while the first saves');
  state.gates[0].release();
  await saving(2);
  assert.deepEqual(state.saves[1], ['01CGD', '05CGD', '07CGD']);
  state.gates[1].release();
  const [ra, rb] = await Promise.all([a, b]);
  assert.deepEqual(ra.downloads, ['01CGD', '05CGD']);
  assert.deepEqual(rb, {
    downloads: ['01CGD', '05CGD', '07CGD'],
    downloads_settings_path: meshSettingsPath('v2'),
    meshes: [{ name: '01CGD' }, { name: '05CGD' }, { name: '07CGD' }],
  });
  assert.deepEqual(state.inUse, ['01CGD', '05CGD', '07CGD']);
  assert.deepEqual(state.manager, ['list 01CGD,05CGD', 'request 05CGD', 'refresh', 'list 01CGD,05CGD,07CGD', 'request 07CGD', 'refresh']);
});

test('each action tells the manager what it is: remove and cancel drop the name, redownload and update keep it', async () => {
  const { state, actions, saving } = fixture('v1', ['01CGD', '05CGD']);
  const all = [
    actions.run('01CGD', 'remove'),
    actions.run('05CGD', 'cancel'),
    actions.run('07CGD', 'redownload'),
    actions.run('07CGD', 'update'),
  ];
  for (let k = 0; k < all.length; k++) {
    await saving(k + 1);
    state.gates[k].release();
  }
  const answers = await Promise.all(all);
  assert.deepEqual(state.saves, [['05CGD'], [], ['07CGD'], ['07CGD']]);
  assert.deepEqual(answers[0].downloads_settings_path, meshSettingsPath('v1'));
  assert.deepEqual(state.manager, [
    'list 05CGD',
    'refresh',
    'list ',
    'cancel 05CGD',
    'refresh',
    'list 07CGD',
    'redownload 07CGD',
    'refresh',
    'list 07CGD',
    'request 07CGD',
    'refresh',
  ]);
});

test('a save that fails changes nothing, and the next action starts from the list as it was', async () => {
  const { state, actions, saving } = fixture('v2', ['01CGD']);
  const a = actions.run('05CGD', 'download');
  const b = actions.run('07CGD', 'download');
  await saving(1);
  state.gates[0].fail(new Error('disk full'));
  await assert.rejects(a, /disk full/);
  await saving(2);
  assert.deepEqual(state.saves[1], ['01CGD', '07CGD'], 'not the list of the save that failed');
  state.gates[1].release();
  await b;
  assert.deepEqual(state.inUse, ['01CGD', '07CGD']);
  assert.deepEqual(state.manager, ['list 01CGD,07CGD', 'request 07CGD', 'refresh']);
});

test('closed while an action saves: close waits for it, nothing is applied or read, and it answers not started', async () => {
  const { state, actions, saving } = fixture('v2', ['01CGD']);
  const a = actions.run('05CGD', 'download');
  const queued = actions.run('07CGD', 'download');
  await saving(1);
  let closed = false;
  const closing = actions.close().then(() => (closed = true));
  await new Promise(r => setImmediate(r));
  assert.equal(closed, false, 'close waits for the save under way');
  state.gates[0].release();
  await assert.rejects(a, NotStartedError);
  await assert.rejects(queued, NotStartedError);
  await closing;
  assert.deepEqual(state.saves, [['01CGD', '05CGD']], 'the action queued behind it saved nothing');
  assert.deepEqual(state.inUse, ['01CGD']);
  assert.deepEqual(state.manager, []);
  await assert.rejects(actions.run('09CGD', 'download'), NotStartedError);
});
