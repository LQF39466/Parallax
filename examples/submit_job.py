"""Annotate two reviews using the local service.

python3 examples/submit_job.py                 # one billable online request
python3 examples/submit_job.py JOB_ID          # export after full execution
"""
import argparse
import json
import sys

from python_client import LLMJobs


def main():
    parser = argparse.ArgumentParser(description="单条运行，或按任务 ID 导出已完成的标注。")
    parser.add_argument("job_id", nargs="?", help="已完成的任务 ID")
    args = parser.parse_args()
    client = LLMJobs()
    if args.job_id:
        if client.status(args.job_id)["state"] != "completed":
            sys.exit(f"任务未完成，请查看 {client.url(args.job_id)}")
        for row in client.results(args.job_id, compact=True):
            print(json.dumps(row, ensure_ascii=False))
        return

    reviews = [("r-01", "包装完整，次日送达。"), ("r-02", "第二天就无法开机。")]
    job_id = client.prepare(
        name="商品评价 · 情感标注",
        run_policy={"online": "review", "batch": "manual"},
        submission_key="review-sentiment-v1",
        config={"provider": "deepseek", "model": "deepseek-flash", "thinking": "off", "maxOutputTokens": 32},
        queries=(
            {"id": key, "prompt": f"判断评价的情感。仅输出正面、负面或中性。\n{text}", "metadata": {"split": "dev"}}
            for key, text in reviews
        ),
    )
    print(job_id)
    print(client.url(job_id), file=sys.stderr)


if __name__ == "__main__":
    main()
