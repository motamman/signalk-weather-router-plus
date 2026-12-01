/**
 * The two tile formats the mesh reader takes (store.ts MESH_FORMATS), named by index.json's version: a version 2 mesh
 * is read through its eight shared columns to the same triangles as its version 1 twin and routed alike; it has no
 * tile without chart data, so none is looked for or left out; a version this code does not read, a tile of the other
 * format than its index, and a tile of the wrong size are refused.
 * Fixture: two 1° tiles side by side (fixture.ts writeGridMesh), written in either format.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
// The module object itself (not a copy of its names), so a test can put its own readSync in store.ts's way.
import nodeFs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { writeGridMesh } from './fixture';
import { meshRoute } from './route';
import { MESH_FORMATS, meshTileFormat, MeshStore, NOCHART_FILE, NO_VALUE, scanNoChartTiles, TILE_COLUMNS, tileColumnOffset } from './store';

const RULES = { draughtM: 2, airDraftM: 18, motorSpeedMs: 1 };
const BOX = { west: 0, south: 0, east: 2, north: 1 };

/** A two-tile mesh in each format, the same cells; the folders are removed afterwards. */
function withTwins(cells: { i: number; j: number; depth?: number }[], fn: (v1: string, v2: string) => void): void {
  const v1 = writeGridMesh(fs.mkdtempSync(path.join(os.tmpdir(), 'mesh-format1-')), cells, 0, 1);
  const v2 = writeGridMesh(fs.mkdtempSync(path.join(os.tmpdir(), 'mesh-format2-')), cells, 0, 2);
  try {
    fn(v1, v2);
  } finally {
    for (const d of [v1, v2]) fs.rmSync(d, { recursive: true, force: true });
  }
}

test('the formats: a tile holds 80 bytes a triangle in version 1 and 122 in version 2; another version is none', () => {
  assert.deepEqual(
    [1, 2].map(v => [MESH_FORMATS[v].magic, MESH_FORMATS[v].triangleBytes]),
    [
      ['WRPMESH1', 80],
      ['WRPMESH2', 122],
    ]
  );
  for (const v of [0, 3, '2', 'constructor', undefined, null]) assert.equal(meshTileFormat(v), undefined, String(v));
  withTwins([{ i: 0, j: 0 }], (v1, v2) => {
    assert.equal(fs.statSync(path.join(v1, 't_0_0.bin')).size, 32 + 2 * 80);
    assert.equal(fs.statSync(path.join(v2, 't_0_0.bin')).size, 32 + 2 * 122);
  });
});

test("the columns: one table gives each format's tile size and where a column starts", () => {
  // The columns in file order, as the mesh build's format names them (s57Work docs/MESH.md, Output).
  assert.deepEqual(
    TILE_COLUMNS.map(c => c[0]),
    [
      'corners',
      'neighbours',
      'mult',
      'depth',
      'clear',
      'hazv',
      'rev',
      'flags',
      'sideFlags',
      'sideClear',
      'sideHazv',
      'cornerFlags',
      'cornerVal',
    ]
  );
  const sizes = TILE_COLUMNS.map(c => c[1] as number);
  const sum = (count: number): number => sizes.slice(0, count).reduce((a, b) => a + b, 0);
  for (const v of [1, 2]) assert.equal(MESH_FORMATS[v].triangleBytes, sum(MESH_FORMATS[v].columns), `version ${v}`);
  assert.deepEqual([MESH_FORMATS[1].columns, MESH_FORMATS[2].columns], [8, TILE_COLUMNS.length]);
  TILE_COLUMNS.forEach((c, k) => assert.equal(tileColumnOffset(c[0]), sum(k), c[0]));
  // The depth column is where the fixture writes it: a tile's depths are read back from that offset alone.
  withTwins([{ i: 0, j: 0, depth: 12 }], (v1, v2) => {
    for (const dir of [v1, v2]) {
      const tile = fs.readFileSync(path.join(dir, 't_0_0.bin'));
      const n = tile.readUInt32LE(8);
      assert.deepEqual(
        Array.from({ length: n }, (_x, t) => tile.readFloatLE(32 + n * tileColumnOffset('depth') + t * 4)),
        [12, 12],
        dir
      );
    }
  });
});

test('a version 2 mesh is read to the same triangles as its version 1 twin, and routed alike', () => {
  withTwins(
    [
      { i: 0, j: 0, depth: 12 },
      { i: 1, j: 0, depth: 7 },
    ],
    (v1, v2) => {
      const a = MeshStore.open(v1).load(BOX);
      const b = MeshStore.open(v2).load(BOX);
      assert.equal(b.n, 4);
      for (const k of ['x', 'y', 'neighbours', 'rev', 'mult', 'depth', 'clear', 'hazv', 'flags'] as const)
        assert.deepEqual([...b[k]], [...a[k]], k);
      const r1 = meshRoute(MeshStore.open(v1), [0.25, 0.25], [1.75, 0.75], RULES);
      const r2 = meshRoute(MeshStore.open(v2), [0.25, 0.25], [1.75, 0.75], RULES);
      assert.ok(r1.ok && r2.ok, JSON.stringify([r1, r2]));
      // The route itself (its stats carry timings, which differ from run to run).
      for (const k of ['path', 'widths', 'lengthM', 'costS', 'endTri'] as const) assert.deepEqual(r2[k], r1[k], k);
    }
  );
});

test('a version 2 tile as read holds its header and the eight shared columns only, with the values of its version 1 twin', () => {
  withTwins([{ i: 0, j: 0, depth: 12 }], (v1, v2) => {
    const s1 = MeshStore.open(v1);
    const s2 = MeshStore.open(v2);
    const a = s1.readTileArrays(s1.index.tiles[0]);
    const b = s2.readTileArrays(s2.index.tiles[0]);
    assert.equal(b.n, 2);
    for (const k of ['corners', 'nb', 'mult', 'depth', 'clear', 'hazv', 'rev', 'flags'] as const) {
      assert.deepEqual([...b[k]], [...a[k]], k);
      // What the array keeps in memory: not the 42 bytes a triangle of the columns that are not read.
      assert.equal(b[k].buffer.byteLength, 32 + b.n * 80, k);
    }
  });
});

test('a tile handed over in pieces is read whole; a reading that ends with more of the file to come is refused, never read as zeros', t => {
  withTwins([{ i: 0, j: 0, depth: 12 }], (_v1, v2) => {
    const store = MeshStore.open(v2);
    const info = store.index.tiles[0];
    const whole = store.readTileArrays(info);
    const columns = ['corners', 'nb', 'mult', 'depth', 'clear', 'hazv', 'rev', 'flags'] as const;
    const readSync = nodeFs.readSync;
    // Every read hands back 40 bytes at most, as a read may with more of the file to come.
    const pieces = t.mock.method(nodeFs, 'readSync', (fd: number, buf: Buffer, offset: number, length: number, position: number) =>
      readSync(fd, buf, offset, Math.min(length, 40), position)
    );
    const inPieces = store.readTileArrays(info);
    assert.ok(pieces.mock.callCount() > 1, 'the tile came in more than one read');
    for (const k of columns) assert.deepEqual([...inPieces[k]], [...whole[k]], k);
    pieces.mock.restore();
    // The first read hands back 40 bytes and the next none, with the file its full size.
    let reads = 0;
    t.mock.method(nodeFs, 'readSync', (fd: number, buf: Buffer, offset: number, length: number, position: number) =>
      reads++ === 0 ? readSync(fd, buf, offset, Math.min(length, 40), position) : 0
    );
    assert.throws(() => store.readTileArrays(info), /mesh tile t_0_0\.bin: read 40 of 192 bytes/);
  });
});

test('the tiles without chart data are found alike when a tile is handed over in pieces', t => {
  withTwins(
    [
      { i: 0, j: 0 },
      { i: 1, j: 0, depth: NO_VALUE },
    ],
    v1 => {
      const index = JSON.parse(fs.readFileSync(path.join(v1, 'index.json'), 'utf8'));
      const whole = scanNoChartTiles(v1, index);
      assert.deepEqual(whole, ['t_1_0.bin']);
      const readSync = nodeFs.readSync;
      // Every read hands back 3 bytes at most: less than one depth.
      const pieces = t.mock.method(nodeFs, 'readSync', (fd: number, buf: Buffer, offset: number, length: number, position: number) =>
        readSync(fd, buf, offset, Math.min(length, 3), position)
      );
      assert.deepEqual(scanNoChartTiles(v1, index), whole);
      assert.ok(pieces.mock.callCount() > 2, 'the depths came in more than one read a tile');
    }
  );
});

test('a version 2 mesh has no tile without chart data: none is looked for, none is left out', () => {
  withTwins(
    [
      { i: 0, j: 0 },
      { i: 1, j: 0, depth: NO_VALUE },
    ],
    (v1, v2) => {
      // The version 1 twin leaves its tile of unknown depth out and keeps the set beside index.json (nochart.test.ts).
      assert.equal(MeshStore.open(v1).tilesWithoutCharts, 1);
      assert.ok(fs.existsSync(path.join(v1, NOCHART_FILE)));
      const store = MeshStore.open(v2);
      assert.equal(store.tilesWithoutCharts, 0);
      assert.equal(store.index.tiles.length, 2);
      assert.ok(store.covers(1.5, 0.5));
      assert.ok(!fs.existsSync(path.join(v2, NOCHART_FILE)), 'nothing is written into a version 2 folder');
      // The side facing the tile of unknown depth keeps its neighbour.
      assert.notEqual(store.load(BOX).neighbours[1], -1);
    }
  );
});

test('refused: an index version this code does not read, a tile of the other format, a tile of the wrong size', () => {
  withTwins([{ i: 0, j: 0 }], (v1, v2) => {
    const reindex = (dir: string, version: number): void => {
      const file = path.join(dir, 'index.json');
      fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')), version }));
    };
    // A version 2 tile cut short by one byte.
    const tile = path.join(v2, 't_0_0.bin');
    fs.writeFileSync(tile, fs.readFileSync(tile).subarray(0, 32 + 2 * 122 - 1));
    assert.throws(() => MeshStore.open(v2).load(BOX), /mesh tile t_0_0\.bin: 275 bytes, expected 276/);
    // Version 1 tiles under an index that says version 2.
    reindex(v1, 2);
    assert.throws(() => MeshStore.open(v1).load(BOX), /mesh tile t_0_0\.bin: bad magic/);
    reindex(v1, 3);
    assert.throws(() => MeshStore.open(v1), /index version 3, this plugin reads versions 1 and 2/);
  });
});
