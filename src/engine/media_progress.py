"""Run the installed yt-dlp CLI with read-only native fragment telemetry."""
import json
import re
import sys
import threading
import time

import yt_dlp
from yt_dlp.downloader.fragment import FragmentFD


start = getattr(FragmentFD, '_start_frag_download', None)
lock = threading.Lock()


def observe(self, ctx, info, *args, **kwargs):
    result = start(self, ctx, info, *args, **kwargs)
    downloader = ctx.get('dl')
    if not hasattr(downloader, 'add_progress_hook'):
        return result
    last = {}
    resumed = ctx.get('fragment_index') or 0

    def report(event):
        try:
            match = re.search(r'-Frag(\d+)(?:\.part)?$', event.get('filename') or '')
            count = ctx.get('total_frags') or ctx.get('fragment_count')
            if not match or not count or event.get('status') not in ('downloading', 'finished'):
                return
            number = int(match[1])
            finished = event['status'] == 'finished'
            now = time.monotonic()
            with lock:
                if not finished and now - last.get(number, 0) < .15:
                    return
                if finished:
                    last.pop(number, None)
                else:
                    last[number] = now
                # No URLs, paths, credentials or media data cross this channel.
                data = [info.get('format_id'), count, resumed, number,
                        event.get('downloaded_bytes') or 0, event.get('total_bytes') or 0, finished]
                sys.stderr.write('FXFRAG ' + json.dumps(data) + '\n')
        except (TypeError, ValueError, OSError):
            pass  # Missing telemetry must never interrupt a transfer.

    downloader.add_progress_hook(report)
    return result


if start:
    FragmentFD._start_frag_download = observe
yt_dlp.main()
