import Homey from 'homey';

module.exports = class BonecoApp extends Homey.App {
  async onInit(): Promise<void> {
    // A late Bluetooth callback that rejects should be logged, not take the whole app down.
    process.on('unhandledRejection', (reason) => {
      this.error('Unhandled promise rejection:', reason instanceof Error ? reason.stack : reason);
    });
    this.log(`BONECO W400 app ${this.homey.manifest.version} started`);
  }
};
