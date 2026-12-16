import os
import tempfile
import unittest
from concurrent.futures import ThreadPoolExecutor
from unittest.mock import patch

import server


class ApprovalTest(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.path = os.path.join(directory.name, "approval.sha256")
        paths = patch.multiple(server, CONF_DIR=directory.name, APPROVAL_FILE=self.path)
        paths.start()
        self.addCleanup(paths.stop)

    def test_only_latest_code_works_once(self):
        old = server._issue_approval()
        new = server._issue_approval()
        self.assertFalse(server._consume_approval(old))
        with ThreadPoolExecutor(2) as pool:
            self.assertEqual(sum(pool.map(server._consume_approval, [new, new])), 1)
        self.assertFalse(os.path.exists(self.path))

    def test_expired_code_is_rejected(self):
        code = server._issue_approval()
        with patch("time.time", return_value=os.path.getmtime(self.path) + 300):
            self.assertFalse(server._consume_approval(code))
        self.assertFalse(os.path.exists(self.path))


if __name__ == "__main__":
    unittest.main()
