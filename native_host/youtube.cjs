'use strict';

// Only recognize video pages. Never pass the original query or browser
// credentials to the media downloader.
function youtubeVideo(value) {
  let page;
  try { page = new URL(value); } catch { return null; }
  if (page.protocol !== 'https:' || page.username || page.password || page.port ||
      !/^(?:(?:www|m|music)\.)?youtube\.com$/.test(page.hostname)) return null;
  const id = page.pathname === '/watch' ? page.searchParams.get('v')
    : /^\/shorts\/([\w-]{11})\/?$/.exec(page.pathname)?.[1];
  if (!id || !/^[\w-]{11}$/.test(id)) return null;
  return { id, url: `https://www.youtube.com/watch?v=${id}` };
}

module.exports = { youtubeVideo };
