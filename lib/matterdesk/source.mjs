import { createHash } from 'node:crypto';

const hash = value => createHash('sha256').update(value).digest('hex');
const key = (home, id) => 'r-' + hash(JSON.stringify([home, id]));
export function cameraSource(control, fallbackName) {
  function snapshot() {
    const state = control.state();
    const camera = state.snapshot;
    if (!state.available || !camera.identity || !camera.homeKey)
      return { home: camera.homeKey, caps: { name: false, roomKey: false } };
    const visible = state.rooms.slice(0, 256);
    const current = state.rooms.find(room => room.id === camera.roomId);
    if (current && !visible.some(room => room.id === current.id)) visible[visible.length - 1] = current;
    const rooms = visible.map(room => ({ key: key(camera.homeKey, room.id), label: room.name }));
    const roomKey = camera.roomId && key(camera.homeKey, camera.roomId);
    return { name: camera.name, home: camera.homeKey, rooms, roomKey: rooms.some(r => r.key === roomKey) ? roomKey : '',
      caps: { name: state.capabilities.rename, roomKey: state.capabilities.move } };
  }
  return {
    initial: { name: fallbackName, ...snapshot() }, canRead: true, snapshot,
    async read() {
      const current = control.state().snapshot;
      await control.refreshMetadata({ expectedIdentity: current.identity, expectedSourceEpoch: current.sourceEpoch, expectedRevision: current.revision });
      if (!control.state().available) throw new Error('Camera metadata unavailable');
      return snapshot();
    },
    async write(patch) {
      for (const field of ['name', 'roomKey']) {
        if (patch[field] === undefined) continue;
        const { snapshot: camera, rooms } = control.state();
        const guard = { expectedIdentity: camera.identity, expectedSourceEpoch: camera.sourceEpoch, expectedRevision: camera.revision };
        if (field === 'name') await control.renameDevice({ ...guard, name: patch.name });
        else {
          const room = rooms.find(item => key(camera.homeKey, item.id) === patch.roomKey);
          if (!room) throw new Error('Unknown camera room');
          await control.moveDevice({ ...guard, roomId: room.id });
        }
      }
    },
  };
}
