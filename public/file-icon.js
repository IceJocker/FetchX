// Local SVGs work offline in both the manager and the sandboxed progress window.
const fileTypes = [
  ['Videos','mp4 mkv mov avi webm flv wmv m4v ts m3u8 mpg mpeg 3gp','#55bcff','M10 7l7 4-7 4z'],
  ['Audio','mp3 wav flac aac m4a ogg opus wma','#ce99ff','M11 14V8l6-2v6m-6 2a2 1.5 0 1 1-4 0 2 1.5 0 1 1 4 0m6-2a2 1.5 0 1 1-4 0 2 1.5 0 1 1 4 0'],
  ['Compressed','zip rar 7z tar gz bz2 xz tgz zst','#ffbf58','M11 6h2m-1 3h2m-3 3h2m-2 3h3'],
  ['Programs','exe msi apk dmg deb rpm appx msix','#65decb','M7 7h10v8H7zm0 3h10'],
  ['Images','jpg jpeg png gif bmp svg webp avif heic ico tiff','#f998bd','M6 15l4-5 3 3 2-2 3 4M15 7h.1'],
  ['Disk','iso img vhd vhdx','#a4b5ff','M16 11a4 4 0 1 1-8 0 4 4 0 1 1 8 0M12 11h.1'],
  ['PDF','pdf','#ff8585','M7 15l4-8 3 6 3-1M8 13l8-2'],
  ['Sheets','xls xlsx csv ods','#60dca1','M7 7h10v8H7zm5 0v8m-5-4h10'],
  ['Slides','ppt pptx odp','#ff9663','M7 7h10v6H7zm5 6v3m-2 0h4'],
  ['Code','js tsx html css json xml py c cpp java sh','#98dbea','M9 8l-3 3 3 3m6-6 3 3-3 3'],
  ['Documents','doc docx txt rtf odt epub md','#83afff','M7 7h10M7 11h10M7 15h6']
];
function fileIcon(task) {
  const ext = /\.([a-z0-9]{1,10})$/i.exec(task.filename)?.[1].toLowerCase();
  const [kind,,color,path] = fileTypes.find(([,list]) => list.split(' ').includes(ext)) ||
    fileTypes.find(([cat]) => cat === task.category) || ['File','','#bac8db','M12 7v8m-4-4 4 4 4-4'];
  // Only the bounded alphanumeric extension and fixed drawing data enter markup.
  const label = (ext || 'file').toUpperCase();
  return `<svg width="24" height="28" viewBox="0 0 24 28" role="img" aria-label="${label} ${kind}" style="flex:none;display:block;stroke:none">
    <rect x="2" y="1" width="20" height="26" rx="4" fill="${color}" fill-opacity=".14"/>
    <path d="${path}" fill="none" stroke="${color}" stroke-width="1.7" stroke-linejoin="round" stroke-linecap="round"/>
    <rect y="18" width="24" height="10" rx="2" fill="${color}"/>
    <text x="12" y="25.6" fill="#101822" text-anchor="middle" font-family="Segoe UI,sans-serif" font-size="7.5" font-weight="800">${label.slice(0,4)}</text>
  </svg>`;
}
