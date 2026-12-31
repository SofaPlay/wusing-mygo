'use strict';

const { execFileSync } = require('node:child_process');

function releaseVersion(tag) {
  const match = typeof tag === 'string' && /^v([1-9]\d{0,5})\.(0|[1-9]\d?)\.(0|[1-9]\d?)$/.exec(tag);
  if (!match || match[0] !== tag) throw new Error('Expected a release tag vMAJOR.MINOR.PATCH (minor and patch: 0–99)');
  const versionCode = Number(match[1]) * 10000 + Number(match[2]) * 100 + Number(match[3]);
  if (versionCode > 2147483647) throw new Error('Release version exceeds versionCode range');
  return { versionName: tag.slice(1), versionCode };
}

function latestPublished(releases) {
  const tags = releases.filter(row => !row.draft && !row.prerelease).map(row => row.tag_name);
  return tags.map(tag => ({ tag, code: releaseVersion(tag).versionCode })).sort((left, right) => right.code - left.code)[0]?.tag || '';
}

function developmentVersion(cwd, env = process.env) {
  function git(...args) {
    try { return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); }
    catch { return ''; }
  }
  let base = env.WUSING_LAST_RELEASE_TAG;
  if (base === undefined) {
    const origin = git('remote', 'get-url', 'origin');
    const github = /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([\w.-]+\/[\w.-]+?)\/?$/.exec(origin);
    const offline = () => git('config', '--local', '--get', 'wusing.lastReleaseTag');
    if (github) {
      let releases;
      try {
        releases = JSON.parse(execFileSync('gh', ['api', '--paginate', '--slurp', `repos/${github[1].replace(/\.git$/, '')}/releases?per_page=100`],
          { encoding: 'utf8', timeout: 8000, maxBuffer: 8 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] })).flat();
      } catch { base = offline(); }
      if (releases) base = latestPublished(releases) || 'none';
    } else base = offline();
    if (!base && (github || git('tag', '--list', 'v[0-9]*'))) {
      throw new Error('Cannot confirm the last published Release. Set WUSING_LAST_RELEASE_TAG to its tag, or none before the first release');
    }
  }
  const commit = env.GITHUB_SHA || git('rev-parse', 'HEAD');
  return { ...(base && base !== 'none' ? releaseVersion(base) : { versionCode: 1 }), buildCommit: commit ? commit.slice(0, 12) : 'local' };
}

module.exports = { releaseVersion, developmentVersion, latestPublished };
