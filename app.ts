import Homey from 'homey';

module.exports = class BonecoApp extends Homey.App {
  async onInit(): Promise<void> {
    this.log('BONECO W400 app started');
  }
};
