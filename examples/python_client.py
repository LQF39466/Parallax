"""Compatibility import for examples run directly from a checkout."""
from pathlib import Path
import sys

# Prefer this checkout's client even if another version is installed.
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
try:
    from llm_jobs import LLMJobs
finally:
    sys.path.pop(0)

__all__ = ["LLMJobs"]
