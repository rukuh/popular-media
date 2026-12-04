const assert = require('assert');
const sonarr = require('../lib/anime/sonarr');

describe('anime - sonarr exclusions', () => {
  const exclusions = {
    tvdbIds: new Set([262954]),
    malIds: new Set([14719, 20899]),
    anilistIds: new Set([14719]),
    titles: new Set(['tokyo revengers'])
  };

  it('normalizes titles and strips the Sonarr year suffix', () => {
    assert.strictEqual(sonarr.normalizeTitle("JoJo's Bizarre Adventure (2012)"), 'jojo s bizarre adventure');
  });

  it('excludes by tvdb, mal, anilist id or normalized title', () => {
    assert.ok(sonarr.isExcluded(exclusions, { tvdbId: '262954' }));
    assert.ok(sonarr.isExcluded(exclusions, { malId: 20899 }));
    assert.ok(sonarr.isExcluded(exclusions, { anilistId: 14719 }));
    assert.ok(sonarr.isExcluded(exclusions, { titles: ['Tokyo Revengers'] }));
  });

  it('does not exclude unrelated shows', () => {
    assert.ok(!sonarr.isExcluded(exclusions, { tvdbId: 1, malId: 2, anilistId: 3, titles: ['Overgeared'] }));
  });
});
