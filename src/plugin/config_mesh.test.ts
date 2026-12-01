/**
 * The plugin config's mesh format (config.ts resolveConfig, meshes.ts MESH_FORMAT_CHOICES): version 1 unless the
 * config names another; each format has its own catalogue address and download list (version 1's in `mesh` itself,
 * where every earlier version kept them; any other format's in `mesh.formats.<id>`), and the resolved config carries
 * those of the format in use; a format the plugin does not offer is refused naming the setting. And the Admin panel's
 * two helpers for it (public/remoteEntry.js), run as the panel defines them.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { runInNewContext } from 'node:vm';
import { CONFIG_SCHEMA, configChoices, MESH_FORMAT_NOTE, type PluginConfig, resolveConfig } from './config';
import { DEFAULT_MESH_CATALOG_URL, MESH_FORMAT_IDS, meshFormatSettings, meshSettingsPath, meshWithDownloads } from './meshes';
import { defaultSettings } from './settings';

const mesh = (m: PluginConfig['mesh']) => resolveConfig({ mesh: m }, defaultSettings()).mesh;

test('mesh format: version 1 when the config names none, with the catalogue and list every earlier version read', () => {
  for (const cfg of [undefined, {}, { mesh: {} }] as (PluginConfig | undefined)[]) {
    const m = resolveConfig(cfg, defaultSettings()).mesh;
    assert.deepEqual([m.format, m.catalogUrl, m.downloads], ['v1', DEFAULT_MESH_CATALOG_URL, []]);
  }
  const both: PluginConfig['mesh'] = {
    catalogUrl: ' http://a/charts/mesh/index.json ',
    downloads: ['01CGD', ' '],
    formats: { v2: { catalogUrl: 'http://b/index.json', downloads: ['07CGD'] } },
  };
  assert.deepEqual(
    [mesh(both).format, mesh(both).catalogUrl, mesh(both).downloads],
    ['v1', 'http://a/charts/mesh/index.json', ['01CGD']],
    "the version 2 format's settings are not read"
  );
});

test('mesh format: version 2 has its own catalogue and its own download list', () => {
  const m = mesh({ format: 'v2', catalogUrl: 'http://a/charts/mesh/index.json', downloads: ['01CGD'] });
  assert.deepEqual(
    [m.format, m.catalogUrl, m.downloads],
    ['v2', 'https://pub-281728c6a69f4f549cf0ec4e83f9fcde.r2.dev/US-ENC/charts/mesh-v2/mesh/index.json', []],
    'the version 1 catalogue and list are not carried over'
  );
  const own = mesh({
    format: 'v2',
    downloads: ['01CGD'],
    formats: { v2: { catalogUrl: 'http://b/index.json', downloads: ['07CGD', '05CGD'] } },
  });
  assert.deepEqual([own.catalogUrl, own.downloads], ['http://b/index.json', ['07CGD', '05CGD']]);
  // The Use switch and the copy choices are by mesh name, whatever the format.
  const shared = mesh({ format: 'v2', disabled: ['01CGD'], preferLocal: ['05CGD'], preferDownload: ['07CGD'] });
  assert.deepEqual([shared.disabled, shared.preferLocal, shared.preferDownload], [['01CGD'], ['05CGD'], ['07CGD']]);
});

test('mesh format: one the plugin does not offer is refused naming the setting', () => {
  for (const format of ['v3', 'V2', '', 2, 'constructor'] as unknown[])
    assert.throws(() => mesh({ format: format as 'v1' }), /^Error: config mesh\.format: .* is not one of v1, v2$/, JSON.stringify(format));
});

test("a format's settings: read from and written to the one place the config keeps them", () => {
  assert.deepEqual([meshSettingsPath('v1'), meshSettingsPath('v2')], [[], ['formats', 'v2']]);
  const cfg = { format: 'v2' as const, downloads: ['01CGD'], disabled: ['09CGD'], formats: { v2: { catalogUrl: 'http://b/index.json' } } };
  assert.deepEqual(meshFormatSettings(cfg, 'v2'), { catalogUrl: 'http://b/index.json' });
  assert.equal(meshFormatSettings(cfg, 'v1'), cfg);
  // Nothing there, or something that is no object (an options file edited by hand): no settings.
  for (const m of [undefined, null, {}, { formats: null }, { formats: { v2: 'x' } }, { formats: ['v2'] }])
    assert.deepEqual(meshFormatSettings(m, 'v2'), {}, JSON.stringify(m));
  // Written where it is read; everything else is kept, and the object given is not changed.
  assert.deepEqual(meshWithDownloads(cfg, 'v2', ['05CGD']), {
    format: 'v2',
    downloads: ['01CGD'],
    disabled: ['09CGD'],
    formats: { v2: { catalogUrl: 'http://b/index.json', downloads: ['05CGD'] } },
  });
  assert.deepEqual(meshWithDownloads(cfg, 'v1', []), { ...cfg, downloads: [] });
  assert.deepEqual(cfg.downloads, ['01CGD']);
  assert.deepEqual(meshWithDownloads(undefined, 'v2', ['07CGD']), { formats: { v2: { downloads: ['07CGD'] } } });
  for (const id of MESH_FORMAT_IDS)
    assert.deepEqual(meshFormatSettings(meshWithDownloads(undefined, id, ['01CGD']), id).downloads, ['01CGD'], id);
});

test('mesh format: the schema and the panel are given the formats, where their settings are kept and the warning', () => {
  const props = CONFIG_SCHEMA.properties.mesh.properties;
  assert.deepEqual(props.format.enum, ['v1', 'v2']);
  assert.equal(props.format.default, 'v1');
  assert.equal(props.format.description, MESH_FORMAT_NOTE);
  const c = configChoices();
  assert.deepEqual(c.mesh_formats, [
    { id: 'v1', label: 'Version 1 (WRPMESH1)', settings_path: [] },
    { id: 'v2', label: 'Version 2 (WRPMESH2)', settings_path: ['formats', 'v2'] },
  ]);
  assert.equal(c.mesh_format_default, 'v1');
  // Each format's catalogUrl and downloads are properties of the schema at its path, so the stock Signal K form can set them too.
  for (const f of c.mesh_formats) {
    let at: { properties: Record<string, unknown> } = CONFIG_SCHEMA.properties.mesh;
    for (const key of f.settings_path) at = at.properties[key] as typeof at;
    assert.ok(at && 'catalogUrl' in at.properties && 'downloads' in at.properties, f.id);
  }
  // The warning says what a version 2 route does not avoid.
  assert.match(MESH_FORMAT_NOTE, /WARNING, version 2: .* does not read those marks\. .* can pass over a charted rock or wreck/);
});

test("the panel's mesh format helpers: the format chosen in the form, and a download list written where its format keeps it", () => {
  const source = fs.readFileSync(path.join(__dirname, '../../public/remoteEntry.js'), 'utf8');
  const from = source.indexOf('  // The mesh format chosen in the form');
  const to = source.indexOf("  /**\n   * The plugin's configuration panel");
  assert.ok(from > 0 && to > from, 'the slice of remoteEntry.js is found');
  const api = runInNewContext(`${source.slice(from, to)}\n({ meshFormatChosen, withMeshDownloads })`, { JSON }) as {
    meshFormatChosen: (choices: unknown, configured: unknown) => { id: string; settings_path: string[] } | null;
    withMeshDownloads: (cfg: unknown, settingsPath: string[], downloads: string[]) => { mesh: unknown };
  };
  const plain = (v: unknown): unknown => JSON.parse(JSON.stringify(v));
  const choices = configChoices();
  assert.equal(api.meshFormatChosen(choices, undefined)?.id, 'v1', 'none named: the default');
  assert.deepEqual(plain(api.meshFormatChosen(choices, 'v2')?.settings_path), ['formats', 'v2']);
  assert.equal(api.meshFormatChosen(choices, 'v9'), null, 'not offered: none chosen');
  const cfg = { meshDir: '/m', mesh: { format: 'v2', downloads: ['01CGD'], formats: { v2: { downloads: ['05CGD'] } } } };
  // The panel writes a list where the plugin does (meshWithDownloads), for every format.
  for (const id of MESH_FORMAT_IDS) {
    const next = api.withMeshDownloads(cfg, meshSettingsPath(id), ['05CGD', '07CGD']);
    assert.deepEqual(plain(next), { meshDir: '/m', mesh: meshWithDownloads(cfg.mesh, id, ['05CGD', '07CGD']) }, id);
  }
  assert.deepEqual(cfg.mesh.formats.v2.downloads, ['05CGD'], 'the form state itself is not changed');
  assert.deepEqual(plain(api.withMeshDownloads({}, ['formats', 'v2'], ['01CGD'])), { mesh: { formats: { v2: { downloads: ['01CGD'] } } } });
});
