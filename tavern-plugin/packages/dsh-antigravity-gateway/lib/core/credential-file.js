import fs from 'node:fs';
import { writeFileAtomicSync } from '../shared/fs-atomic.js';
/** Internal file-mirror boundary. CredentialStore owns parsing and fallback policy. */
export const credentialFile = {
    read(file) {
        if (!fs.existsSync(file))
            return undefined;
        return JSON.parse(fs.readFileSync(file, 'utf8'));
    },
    write(file, payload) {
        writeFileAtomicSync(file, JSON.stringify(payload, null, 2), { mode: 0o600 });
    },
    remove(file) {
        if (fs.existsSync(file))
            fs.unlinkSync(file);
    },
    exists(file) {
        return fs.existsSync(file);
    },
};
//# sourceMappingURL=credential-file.js.map