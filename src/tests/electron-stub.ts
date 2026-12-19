export const safeStorage = {
  isEncryptionAvailable: (): boolean => false,
  encryptString: (plain: string): Buffer => Buffer.from(plain, 'utf8'),
  decryptString: (buf: Buffer): string => buf.toString('utf8'),
};
