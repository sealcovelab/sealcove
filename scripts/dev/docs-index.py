"""Rebuild the local section index after changing any page in site/docs."""
import json, re, html, sys
from pathlib import Path
# optional argument: a site directory other than the repository's (used by scripts/ops/cutover-site.sh --dry-run)
root = Path(sys.argv[1]).resolve() if len(sys.argv) > 1 else Path(__file__).resolve().parents[2] / 'site'
entries = []
def plain(markup):
    text = html.unescape(re.sub('<[^>]*>', ' ', markup))
    return ' '.join(text.split()).strip(' #')
for page in sorted((root / 'docs').glob('*.html')):
    doc = page.read_text().split('<article class="prose">', 1)[1].split('</article>', 1)[0]
    name = plain(re.search('<h1>(.*?)</h1>', doc)[1])
    url = '/docs/' + ('' if page.stem == 'index' else page.name)
    sections = re.split('<h[23] id="([^"]+)">', doc)
    entries.append([name, name, url, plain(sections[0])])
    for key, section in zip(sections[1::2], sections[2::2]):
        title, body = re.split('</h[23]>', section, maxsplit=1)
        entries.append([name, plain(title), url + '#' + key, plain(body)])
(root / 'assets/topics.json').write_text(json.dumps(entries, ensure_ascii=False))
print(len(entries), 'indexed topics')
