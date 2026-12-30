/** Upload malware scanning boundary. No production scanner is integrated yet. */
export interface UploadScanner {
  readonly productionGrade: boolean;
  scan(bytes: Buffer): Promise<'clean' | 'infected'>;
}

/** Dev-only: rejects the EICAR test signature, accepts everything else. Not a real scanner. */
export class DevOnlyScanner implements UploadScanner {
  readonly productionGrade = false;
  async scan(bytes: Buffer): Promise<'clean' | 'infected'> {
    return bytes.toString('latin1').includes('EICAR-STANDARD-ANTIVIRUS-TEST-FILE')
      ? 'infected'
      : 'clean';
  }
}
