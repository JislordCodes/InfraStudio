"""Deletes everything that costs money once THRESHOLD_USD of usage is reached, or
the remaining promotional credit falls to MIN_CREDIT_LEFT_USD.

Runs hourly. It reads the real spend itself and does nothing below the threshold,
so invoking it by accident is harmless. Deletion is permanent: servers, images,
snapshots, disks, fixed addresses and every S3 bucket in the account.

Test events (neither can delete real resources):
  {"dryRun": true, "threshold": 0}            report what would be deleted
  {"testBucket": "infrastudio-guard-test-x"}  delete that throwaway bucket only
"""
import os

import boto3
from botocore.exceptions import ClientError

REGION = os.environ["AWS_REGION"]
BUDGET = os.environ["BUDGET_NAME"]
RULE = os.environ["RULE_NAME"]
THRESHOLD = float(os.environ["THRESHOLD_USD"])
MIN_LEFT = float(os.environ["MIN_CREDIT_LEFT_USD"])
TEST_PREFIX = "infrastudio-guard-test-"


def spend(account):
    """Usage so far and credit still unspent. Either can trigger on its own."""
    seen = {}
    try:
        budgets = boto3.client("budgets", region_name="us-east-1")
        budget = budgets.describe_budget(AccountId=account, BudgetName=BUDGET)["Budget"]
        seen["used"] = float(budget["CalculatedSpend"]["ActualSpend"]["Amount"])
    except Exception as e:  # one broken source must not hide the other
        print("budget unreadable:", e)
    try:
        state = boto3.client("freetier", region_name="us-east-1").get_account_plan_state()
        left = state.get("accountPlanRemainingCredits", {}).get("amount")
        if left is not None:
            seen["creditLeft"] = float(left)
    except Exception as e:
        print("credit unreadable:", e)
    return seen


def should_delete(seen, threshold):
    used_up = "used" in seen and seen["used"] >= threshold
    nearly_out = "creditLeft" in seen and seen["creditLeft"] <= MIN_LEFT
    return used_up or nearly_out


def targets(ec2, s3):
    states = [{"Name": "instance-state-name", "Values": ["pending", "running", "stopping", "stopped"]}]
    return {
        "instances": [i["InstanceId"] for r in ec2.describe_instances(Filters=states)["Reservations"] for i in r["Instances"]],
        "addresses": [a["AllocationId"] for a in ec2.describe_addresses()["Addresses"]],
        "volumes": [v["VolumeId"] for v in ec2.describe_volumes()["Volumes"]],
        "images": [i["ImageId"] for i in ec2.describe_images(Owners=["self"])["Images"]],
        "snapshots": [s["SnapshotId"] for s in ec2.describe_snapshots(OwnerIds=["self"])["Snapshots"]],
        "buckets": [b["Name"] for b in s3.list_buckets()["Buckets"]],
    }


def delete_bucket(s3, name):
    for page in s3.get_paginator("list_object_versions").paginate(Bucket=name):
        keys = [{"Key": o["Key"], "VersionId": o["VersionId"]}
                for o in page.get("Versions", []) + page.get("DeleteMarkers", [])]
        if keys:
            result = s3.delete_objects(Bucket=name, Delete={"Objects": keys, "Quiet": True})
            if result.get("Errors"):
                raise RuntimeError(result["Errors"][0])
    for upload in s3.list_multipart_uploads(Bucket=name).get("Uploads", []):
        s3.abort_multipart_upload(Bucket=name, Key=upload["Key"], UploadId=upload["UploadId"])
    s3.delete_bucket(Bucket=name)


def delete_all(ec2, s3, found):
    errors = []

    def attempt(label, fn, **kwargs):
        try:
            fn(**kwargs)
            print("deleted", label)
        except Exception as e:  # carry on; the next hourly run retries
            errors.append(f"{label}: {e}")
            print("FAILED", label, e)

    if found["instances"]:
        attempt("servers", ec2.terminate_instances, InstanceIds=found["instances"])
        attempt("wait for servers", ec2.get_waiter("instance_terminated").wait, InstanceIds=found["instances"])
    for a in found["addresses"]:
        attempt(a, ec2.release_address, AllocationId=a)
    for v in targets(ec2, s3)["volumes"]:  # server disks are already gone by now
        attempt(v, ec2.delete_volume, VolumeId=v)
    for i in found["images"]:
        attempt(i, ec2.deregister_image, ImageId=i)
    for s in found["snapshots"]:
        attempt(s, ec2.delete_snapshot, SnapshotId=s)
    for b in found["buckets"]:
        attempt(b, lambda name: delete_bucket(s3, name), name=b)
    return errors


def permission_checks(ec2, found):
    """AWS dry runs: "DryRunOperation" means the call would have been allowed."""
    checks = {}

    def check(label, fn, **kwargs):
        try:
            fn(DryRun=True, **kwargs)
        except ClientError as e:
            checks[label] = e.response["Error"]["Code"]

    if found["instances"]:
        check("terminate servers", ec2.terminate_instances, InstanceIds=found["instances"])
    for a in found["addresses"]:
        check("release address", ec2.release_address, AllocationId=a)
    for v in found["volumes"]:
        check("delete disk", ec2.delete_volume, VolumeId=v)
    return checks


def lambda_handler(event, context):
    account = context.invoked_function_arn.split(":")[4]
    ec2 = boto3.client("ec2", region_name=REGION)
    s3 = boto3.client("s3", region_name=REGION)

    test_bucket = event.get("testBucket")
    if test_bucket:
        if not test_bucket.startswith(TEST_PREFIX):
            raise ValueError("testBucket must be a throwaway test bucket")
        delete_bucket(s3, test_bucket)
        return {"deletedTestBucket": test_bucket}

    dry_run = bool(event.get("dryRun"))
    threshold = float(event.get("threshold", THRESHOLD)) if dry_run else THRESHOLD
    seen = spend(account)
    fire = should_delete(seen, threshold)
    print(seen, "threshold", threshold, "fire", fire)

    if dry_run:
        found = targets(ec2, s3)
        return {"seen": seen, "threshold": threshold, "wouldDelete": fire,
                "targets": found, "permissions": permission_checks(ec2, found)}
    if not fire:
        return {"seen": seen, "threshold": threshold, "deleted": False}

    errors = delete_all(ec2, s3, targets(ec2, s3))
    left = {kind: ids for kind, ids in targets(ec2, s3).items() if ids}
    if not left and not errors:
        # Job done. Switch off so it never deletes anything set up later.
        boto3.client("events", region_name=REGION).disable_rule(Name=RULE)
    return {"seen": seen, "deleted": True, "errors": errors, "left": left}
