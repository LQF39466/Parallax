"""Standard-library client for the local Parallax service."""

import http.client
import json
import time
from urllib.parse import quote, urlencode, urlsplit


def _job_path(job_id):
    return "/api/jobs/" + quote(job_id, safe="")


def _jsonl(record):
    return (json.dumps(record, ensure_ascii=False, separators=(",", ":"), allow_nan=False) + "\n").encode()


def _chunks(header, queries):
    yield _jsonl(header)
    # Coalesce small queries to avoid one TCP write per row.
    buffer = bytearray()
    for query in queries:
        buffer.extend(_jsonl(query))
        if len(buffer) >= 64 * 1024:
            yield bytes(buffer)
            buffer.clear()
    if buffer:
        yield bytes(buffer)


def _prepare_header(submission_key, run_policy):
    if not isinstance(submission_key, str) or not submission_key.strip():
        raise ValueError("prepare requires a stable submission_key")
    header = {"prepare": True, "startPaused": True, "submissionKey": submission_key}
    if run_policy is not None:
        if (not isinstance(run_policy, dict) or set(run_policy) != {"online", "batch"}
                or run_policy["online"] not in ("review", "auto", "paused")
                or run_policy["batch"] not in ("manual", "auto")):
            raise ValueError("Specify online (review/auto/paused) and batch (manual/auto)")
        header["runPolicy"] = run_policy
    return header


def _batch_groups(batches):
    if not isinstance(batches, (list, tuple)) or not batches:
        raise ValueError("Pass a non-empty list of batches")
    first, ids = {}, set()
    for batch in batches:
        key = batch.get("id") if isinstance(batch, dict) else None
        if not isinstance(key, str) or not key or key in ids:
            raise ValueError("Each batch needs a unique string id")
        config = batch.get("config")
        if not isinstance(config, dict) or not all(isinstance(config.get(k), str) for k in ("provider", "model")):
            raise ValueError("Each batch config needs a provider and model")
        ids.add(key)
        first.setdefault((config["provider"], config["model"]), key)
    return first, ids


class LLMJobs:
    def __init__(self, base_url="http://127.0.0.1:3210", timeout=180):
        url = urlsplit(base_url)
        if url.scheme != "http" or url.hostname not in ("localhost", "127.0.0.1"):
            raise ValueError("This client targets a local HTTP service only")
        self.host, self.port, self.timeout = url.hostname, url.port or 3210, timeout

    def url(self, job_id):
        """Return the job's console URL."""
        return f"http://{self.host}:{self.port}/#job/{quote(job_id, safe='')}"

    def task_url(self, task_id):
        """Return the comparison task's console URL."""
        return f"http://{self.host}:{self.port}/#task/{quote(task_id, safe='')}"

    def _connection(self):
        return http.client.HTTPConnection(self.host, self.port, timeout=self.timeout)

    @staticmethod
    def _json_response(response):
        data = json.loads(response.read())
        if response.status >= 400:
            raise RuntimeError(f"HTTP {response.status}: {data.get('error', data)}")
        return data

    def _request(self, path, payload=None):
        conn = self._connection()
        try:
            if payload is None:
                conn.request("GET", path)
            else:
                conn.request("POST", path, json.dumps(payload, allow_nan=False),
                             {"Content-Type": "application/json"})
            return self._json_response(conn.getresponse())
        finally:
            conn.close()

    def _submit(self, chunks, *, task=False):
        conn = self._connection()
        try:
            try:
                conn.request(
                    "POST", "/api/tasks" if task else "/api/jobs", body=chunks,
                    headers={"Content-Type": "application/x-ndjson"},
                    encode_chunked=True,
                )
            except OSError as send_error:
                # The server may reject the header during upload. Preserve the original
                # HTTP error and never replay a request with unknown billing status.
                try:
                    response = conn.getresponse()
                except (OSError, http.client.HTTPException):
                    raise send_error
            else:
                response = conn.getresponse()
            data = self._json_response(response)
            return data if task else data["id"]
        finally:
            conn.close()

    def prepare(self, *, queries, submission_key, config=None, batches=None, name=None,
                budget=None, run_policy=None):
        """Use the console's run preferences, which can authorize full execution.

        Override both modes for this job with run_policy. Set online to "review"
        (one paid sample), "auto" (continue on success), or "paused", and batch
        to "manual" or "auto". Mixed jobs need both modes on "auto" to continue.
        Use submit(start_paused=True) for an unconditional zero-call import.
        """
        header = _prepare_header(submission_key, run_policy)
        return self._send_job(header, queries, config, batches, name, budget)

    def prepare_task(self, *, name, batches, queries, submission_key, run_policy=None,
                     budget=None, budgets=None, shared=False):
        """Create one job per (provider, model) and return the task with its jobs.

        Run preferences apply to each job and may authorize full execution.
        Set budget={"currency": "USD", "limit": 50} to share a cap across jobs.
        Map optional per-model budgets and price tables to each first batch id.
        Normally each query specifies its batch. With shared=True, fan out
        untagged prompts to every model, numbering missing ids from 1.
        """
        header = _prepare_header(submission_key, run_policy)
        first, ids = _batch_groups(batches)
        if not isinstance(name, str) or not name.strip():
            raise ValueError("prepare_task requires a name")
        if not isinstance(shared, bool):
            raise ValueError("shared must be boolean")
        if shared and len(first) != len(batches):
            raise ValueError("shared=True requires one batch per provider and model")
        if isinstance(queries, (str, bytes, dict)):
            raise ValueError("Pass an iterable of queries")
        header["batches"] = batches
        header["name"] = name
        if budget is not None:
            if not isinstance(budget, dict):
                raise ValueError("budget must be a dictionary")
            header["budget"] = budget
        if budgets is not None:
            if not isinstance(budgets, dict) or not set(budgets).issubset(first.values()):
                raise ValueError("Key budgets by the first batch id for each provider and model")
            header["budgets"] = budgets

        def rows():
            for index, query in enumerate(queries, 1):
                if shared:
                    if isinstance(query, str):
                        query = {"prompt": query}
                    if not isinstance(query, dict) or "batch" in query:
                        raise ValueError("shared=True accepts only queries without a batch")
                    for batch in first.values():
                        yield {"id": str(index), **query, "batch": batch}
                else:
                    if (not isinstance(query, dict) or not isinstance(query.get("batch"), str)
                            or query["batch"] not in ids):
                        raise ValueError("Each query needs a declared batch, or use shared=True")
                    yield query

        return self._submit(_chunks(header, rows()), task=True)

    def tasks(self):
        """List comparison tasks."""
        return self._request("/api/tasks")

    def task(self, task_id):
        """Fetch a comparison task and its jobs."""
        return self._request("/api/tasks/" + quote(task_id, safe=""))

    def set_task_budget(self, task_id, budget):
        """Change the shared spending cap. A null limit removes only this cap."""
        if not isinstance(budget, dict):
            raise ValueError("budget must be a dictionary")
        return self._request("/api/tasks/" + quote(task_id, safe="") + "/budget", budget)

    def submit(self, *, queries, config=None, batches=None, name=None, submission_key=None,
               start_paused=False, budget=None):
        """Submit the full job immediately unless start_paused=True."""
        if not isinstance(start_paused, bool):
            raise ValueError("start_paused must be boolean")
        header = {"startPaused": True} if start_paused else {}
        if submission_key is not None:
            header["submissionKey"] = submission_key
        return self._send_job(header, queries, config, batches, name, budget)

    def _send_job(self, header, queries, config, batches, name, budget):
        if (config is None) == (batches is None):
            raise ValueError("Pass exactly one of config or batches")
        if isinstance(queries, (str, bytes, dict)):
            raise ValueError("Pass an iterable of queries, e.g. [prompt]")
        if batches is not None:
            first, _ = _batch_groups(batches)
            if len(first) > 1:
                raise ValueError("A job supports one provider and model. Use prepare_task() for comparisons.")
            header["batches"] = batches
        else:
            header["config"] = config
        if name is not None:
            header["name"] = name
        if budget is not None:
            header["budget"] = budget

        return self._submit(_chunks(header, queries))

    def submit_file(self, path):
        """Stream existing JSONL. Its first line specifies the run mode and budget."""
        with open(path, "rb") as source:
            return self._submit(iter(lambda: source.read(64 * 1024), b""))

    def providers(self):
        """List recognized providers and their catalog capabilities, without external requests."""
        return self._request("/api/providers")

    def models(self, provider, *, protocol=None, source="provider"):
        """Fetch the provider catalog, or request the public reference explicitly."""
        params = {"source": source}
        if protocol:
            params["protocol"] = protocol
        return self._request(f"/api/providers/{quote(provider, safe='')}/models?{urlencode(params)}")

    def health(self):
        return self._request("/api/status")

    def status(self, job_id):
        return self._request(_job_path(job_id))

    def item(self, item_id):
        """Read one request, including its decoded input, result and error."""
        if type(item_id) is not int or item_id < 1:
            raise ValueError("item_id must be a positive integer")
        row = self._request(f"/api/items/{item_id}")
        for key in ("input", "result", "error"):
            if isinstance(row.get(key), str):
                row[key] = json.loads(row[key])
        return row

    def run_one(self, job_id, item_id):
        """Run the specified queued item of a paused job using its numeric item ID."""
        if type(item_id) is not int or item_id < 1:
            raise ValueError("item_id must be a positive integer")
        return self._request(_job_path(job_id) + "/run-one", {"itemId": item_id})

    def pause(self, job_id):
        """Stop new dispatches. In-flight requests may still incur charges."""
        return self._request(_job_path(job_id) + "/pause", {})

    def resume(self, job_id):
        """Release retries and provider cooldowns, authorizing full execution."""
        return self._request(_job_path(job_id) + "/resume", {})

    def continue_job(self, job_id):
        """Authorize full execution while respecting automatic rate limits."""
        return self._request(_job_path(job_id) + "/continue", {})

    def set_budget(self, job_id, budget):
        """Update a job's budget. Unit prices are per million tokens."""
        if not isinstance(budget, dict):
            raise ValueError("budget must be a dictionary")
        return self._request(_job_path(job_id) + "/budget", budget)

    def native_batch(self, job_id, batch_id, action, *, remote_id=None):
        """Control a nativeBatches entry by its local ID. Cancel also pauses new submissions."""
        if action not in ("poll", "cancel", "attach", "abandon"):
            raise ValueError("Unknown native batch action")
        payload = {"action": action}
        if action == "attach":
            if not remote_id:
                raise ValueError("attach requires remote_id")
            payload["remoteId"] = remote_id
        path = _job_path(job_id) + "/native-batches/" + quote(batch_id, safe="")
        return self._request(path, payload)

    def wait(self, job_id, interval=5):
        """Wait through a single run. Return on completion, review, pause or a blocked job."""
        while True:
            fatal = self.health().get("fatal")
            if fatal is not None:
                raise RuntimeError(f"Parallax stopped: {fatal}")
            status = self.status(job_id)
            if status["state"] in ("completed", "needs_attention", "preflight_blocked"):
                return status
            if status["state"] == "paused":
                single = status.get("single") or {}
                if single.get("state") not in ("pending", "running"):
                    return status
            time.sleep(interval)

    def results(self, job_id, *, compact=False):
        """Stream JSONL. Wait for completed before using the export as a final dataset."""
        conn = self._connection()
        try:
            path = _job_path(job_id) + "/export"
            conn.request("GET", path + ("?format=compact" if compact else ""))
            response = conn.getresponse()
            if response.status >= 400:
                self._json_response(response)
            for line in response:
                if line.strip():
                    yield json.loads(line)
        finally:
            conn.close()
