#!/usr/bin/env python3
"""Run one billable OpenCode System One decision through the local service."""
import json
import sys

from python_client import LLMJobs


def main():
    client = LLMJobs()
    job_id = client.prepare(
        name="工单紧急程度",
        run_policy={"online": "review", "batch": "manual"},
        submission_key="ticket-urgency-jev-v1",
        config={
            "provider": "opencode",
            "model": "jev-1.13",
            "questions": {
                "urgent": {
                    "type": "choice",
                    "instructions": "Does this request require urgent attention?",
                    "criteria": {"Yes": "Ongoing loss or service outage", "No": "Routine request"},
                }
            },
        },
        queries=[{"id": "ticket-1", "prompt": "Payments have failed for three days and I am losing sales."}],
    )
    print(client.url(job_id), file=sys.stderr)
    if client.wait(job_id)["state"] == "completed":
        print(json.dumps(next(client.results(job_id, compact=True)), ensure_ascii=False))


if __name__ == "__main__":
    main()
