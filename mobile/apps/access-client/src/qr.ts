import qrcode from 'qrcode-terminal';

/** Render a terminal QR. The callback form avoids qrcode-terminal's console side effect. */
export async function renderQr(uri: string, write: (text: string) => void = (text) => process.stdout.write(text)): Promise<void> {
  await new Promise<void>((resolve) => {
    qrcode.generate(uri, { small: true }, (qr: string) => {
      write(`${qr}\n`);
      resolve();
    });
  });
}
