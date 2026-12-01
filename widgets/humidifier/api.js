'use strict';

// Widget API: the page asks for the state of the device chosen in its settings (?id=<device id>).
module.exports = {
  async getState({ homey, query }) {
    return homey.app.getWidgetState(query.id);
  },
};
