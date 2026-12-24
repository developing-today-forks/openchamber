const releaseConfig = require('./package.json').build;

module.exports = {
  ...releaseConfig,
  mac: {
    ...releaseConfig.mac,
    notarize: Boolean(process.env.APPLE_ID && process.env.APPLE_APP_SPECIFIC_PASSWORD && process.env.APPLE_TEAM_ID),
  },
};
