import { Global, Module } from '@nestjs/common';
import { EnvKeyProvider } from './env-key.provider';
import { FieldEncryptionService } from './field-encryption.service';
import { KEY_PROVIDER } from './key-provider.interface';

@Global()
@Module({
  providers: [
    {
      provide: KEY_PROVIDER,
      useClass: EnvKeyProvider,
    },
    FieldEncryptionService,
  ],
  exports: [KEY_PROVIDER, FieldEncryptionService],
})
export class CryptoModule {}

