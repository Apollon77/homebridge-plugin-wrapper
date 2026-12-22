import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const packageJSONPath = join(__dirname, '../package.json');
const packageMetadata = JSON.parse(readFileSync(packageJSONPath, 'utf8'));
export default function getVersion() {
    return packageMetadata.version;
}
export function getRequiredNodeVersion() {
    return packageMetadata.engines.node;
}
//# sourceMappingURL=version.js.map