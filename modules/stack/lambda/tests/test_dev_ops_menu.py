"""dev-ops telegram requests: the command menu is read from the repository's botCommands.ts at the main commit.

Run: python3 -m unittest discover -s modules/stack/lambda/tests
"""

import os
import re
import unittest
from unittest import mock

from test_dev_ops_sensitive import load_dev_ops

REPO_ROOT = os.path.join(os.path.dirname(__file__), "..", "..", "..", "..")


class MenuCommands(unittest.TestCase):
    def test_every_entry_of_the_real_file_including_multi_line_ones(self):
        dev_ops = load_dev_ops()
        with open(os.path.join(REPO_ROOT, dev_ops.MENU_FILE), encoding="utf-8") as source:
            text = source.read()
        with mock.patch.object(dev_ops, "raw_file", return_value=text) as raw:
            commands = dev_ops.menu_commands("abc1234")
        raw.assert_called_once_with("abc1234", "scripts/dev-worker/src/constants/botCommands.ts")
        # Whatever the language of the descriptions: each command once, with its description
        self.assertEqual(len([line for line in commands if re.fullmatch(r"/up — \S.*", line)]), 1)
        # prettier puts a long entry on several lines with a trailing comma: it is listed too
        self.assertTrue(any(line.startswith("/autocompact — ") for line in commands))
        self.assertEqual(len(commands), text.count("command: '"))


if __name__ == "__main__":
    unittest.main()
