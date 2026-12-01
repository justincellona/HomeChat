// electron-builder "afterSign" step: re-sign the Mac app with the "HomeChat Code Signing" certificate.
// Why: macOS remembers permissions (Local Network, Accessibility, microphone) per signing identity.
// Ad-hoc signatures differ on every build, so every update had to be allowed again; a fixed
// certificate keeps them. electron-builder won't use a self-signed certificate (it isn't "trusted"),
// but codesign will, so we sign here. Without the certificate (another Mac), the build stays ad-hoc.
const { execFileSync } = require('child_process');
const path = require('path');

const IDENTITY = 'HomeChat Code Signing';

exports.default = async function signMac(context) {
  if (context.electronPlatformName !== 'darwin') return;
  const ids = execFileSync('security', ['find-identity', '-p', 'codesigning'], { encoding: 'utf8' });
  if (!ids.includes(`"${IDENTITY}"`)) {
    console.warn(`  • "${IDENTITY}" certificate not found; leaving the app ad-hoc signed`);
    return;
  }
  const app = path.join(context.appOutDir, `${context.packager.appInfo.productFilename}.app`);
  execFileSync('codesign', ['--force', '--deep', '--sign', IDENTITY, app], { stdio: 'inherit' });
  execFileSync('codesign', ['--verify', '--deep', '--strict', app], { stdio: 'inherit' });
  console.log(`  • signed ${path.basename(app)} with "${IDENTITY}"`);
};
