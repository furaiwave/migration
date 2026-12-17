import * as os from 'node:os';
import * as path from 'node:path';

/** The app's only folder for temporary data: sessions, staged uploads, data-tool jobs. */
export const SESSION_ROOT = path.resolve(
  process.env.DBF_SESSION_DIR ??
    path.join(os.tmpdir(), 'dbf-inspector-sessions'),
);
export const UPLOAD_ROOT = path.join(SESSION_ROOT, '.uploads');
