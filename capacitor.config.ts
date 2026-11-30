import type { CapacitorConfig } from '@capacitor/cli';
const config: CapacitorConfig = {
  appId: 'app.tessera.personal', appName: 'Tessera', webDir: 'dist',
  loggingBehavior: 'none',
  android: { allowMixedContent: false },
  plugins: {
    CapacitorSQLite: { androidIsEncryption: false },
    // Use CSS system bar and cutout insets without duplicate native padding.
    SystemBars: { insetsHandling: 'css', style: 'DEFAULT', hidden: false },
  },
};
export default config;
