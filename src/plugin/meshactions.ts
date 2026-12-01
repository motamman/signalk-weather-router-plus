/**
 * The configuration panel's per-mesh actions (POST /api/meshes/:name/:action): download, update and redownload add
 * the mesh to the download list of the mesh format in use, remove and cancel drop it. The list is saved in the
 * plugin's options (no restart), then becomes the one in use, the manager takes it, and a pass runs.
 *
 * One action at a time, in the order they came: each builds its list from the list the one before it left, so two
 * pressed together both count. The actions belong to one start of the plugin: `close` (the plugin stopping) lets the
 * action under way end and resolves when it has, and the plugin waits for that before it clears its configuration, so
 * an action never meets a later start. An action that finds the plugin stopped when its save returns does nothing
 * more; its list is in the options file, as the owner asked, for the next start.
 */

import { NotStartedError } from './errors';
import { type MeshAction, type MeshFormatChoice, type MeshManager, meshSettingsPath } from './meshes';

/** What the actions work with. `Saved` is whatever `save` hands on to `apply` (the plugin's options as written). */
export interface MeshActionDeps<Saved> {
  /** The mesh format in use and its download list, as they are now. */
  current: () => { format: MeshFormatChoice; downloads: string[] };
  /** Write the format's list into the plugin's options; resolves once written, rejects when it could not be. */
  save: (format: MeshFormatChoice, downloads: string[]) => Promise<Saved>;
  /** The list just saved becomes the one in use. */
  apply: (saved: Saved, downloads: string[]) => void;
  manager: Pick<MeshManager, 'setDownloads' | 'redownload' | 'request' | 'cancel' | 'refresh'>;
  /** The mesh list as GET /api/meshes answers it. */
  answer: () => object;
}

/** An action's answer: the mesh list, the download list, and where its format keeps its settings (the panel's form writes it there). */
export type MeshActionAnswer = { downloads: string[]; downloads_settings_path: string[] } & object;

export class MeshActions<Saved> {
  /** The last action asked for, settled or not; never rejects (each caller has its own action's outcome). */
  private tail: Promise<void> = Promise.resolve();
  private closed = false;

  constructor(private readonly deps: MeshActionDeps<Saved>) {}

  /** Do `action` on mesh `name`, after the actions asked for before it. Rejects with NotStartedError once closed. */
  run(name: string, action: MeshAction): Promise<MeshActionAnswer> {
    const mine = this.tail.then(() => this.one(name, action));
    this.tail = mine.then(
      () => undefined,
      () => undefined
    );
    return mine;
  }

  private async one(name: string, action: MeshAction): Promise<MeshActionAnswer> {
    if (this.closed) throw new NotStartedError();
    const { format, downloads: before } = this.deps.current();
    const list = new Set(before);
    if (action === 'remove' || action === 'cancel') list.delete(name);
    else list.add(name);
    const downloads = [...list];
    // Only once the options are saved: a failed save leaves no request behind for a later pass to act on.
    const saved = await this.deps.save(format, downloads);
    if (this.closed) throw new NotStartedError();
    this.deps.apply(saved, downloads);
    const m = this.deps.manager;
    m.setDownloads(downloads);
    if (action === 'redownload') m.redownload(name);
    if (action === 'download' || action === 'update') m.request(name);
    if (action === 'cancel') m.cancel(name);
    await m.refresh();
    if (this.closed) throw new NotStartedError();
    return { downloads, downloads_settings_path: meshSettingsPath(format), ...this.deps.answer() };
  }

  /** No further action starts; resolves when the one under way has ended. */
  close(): Promise<void> {
    this.closed = true;
    return this.tail;
  }
}
