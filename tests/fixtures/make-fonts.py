# 「フォントを読み込む」のテスト用の小さなフォントを作る（一度だけ実行して、できたファイルをリポジトリに入れる）
#   pip install fonttools
#   python3 tests/fixtures/make-fonts.py
#
# - fonts-small.ttc：BIZ UDゴシックと BIZ UD明朝から「あいう日本語ABC」だけを取り出し、1つにまとめたもの
# - restricted.ttf：埋め込み禁止の印（OS/2 の fsType = 2）を付けたもの
import os
from fontTools import subset
from fontTools.ttLib import TTCollection, TTFont

here = os.path.dirname(os.path.abspath(__file__))
root = os.path.join(here, '..', '..')
text = 'あいう日本語ABC'


def small(path):
    options = subset.Options()
    options.layout_features = []
    options.hinting = False
    options.name_IDs = ['*']
    options.name_languages = ['*']
    font = TTFont(path)
    sub = subset.Subsetter(options)
    sub.populate(text=text)
    sub.subset(font)
    return font


gothic = small(os.path.join(root, 'vendor/fonts/BIZUDGothic-Regular.ttf'))
mincho = small(os.path.join(root, 'vendor/fonts-extra/BIZUDMincho-Regular.ttf'))
collection = TTCollection()
collection.fonts = [gothic, mincho]
collection.save(os.path.join(here, 'fonts-small.ttc'))

restricted = small(os.path.join(root, 'vendor/fonts/BIZUDGothic-Regular.ttf'))
restricted['OS/2'].fsType = 2
restricted.save(os.path.join(here, 'restricted.ttf'))
