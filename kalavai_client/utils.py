import json, base64
import os
import uuid
import requests
from pathlib import Path
import shutil
import subprocess
import re
from datetime import datetime, timedelta

from jinja2 import Template

from rich.table import Table
import yaml

import kalavai_client
from kalavai_client.auth import KalavaiAuth
from kalavai_client.env import (
    KUBE_VERSION,
    SERVER_IP_KEY,
    DOCKER_COMPOSE_TEMPLATE,
    DEFAULT_CONTAINER_NAME,
    DEFAULT_FLANNEL_IFACE,
    DEFAULT_VPN_CONTAINER_NAME,
    USER_COMPOSE_FILE,
    USER_COOKIE,
    KALAVAI_USER_ID,
    FORCE_WATCHER_API_KEY_URL,
    FORCE_WATCHER_API_URL,
    USER_LOCAL_SERVER_FILE,
    CONTAINER_CMD,
    user_path
)
from kalavai_client.api_models import TokenType

GITHUB_ORG = "kalavai-net"
GITHUB_REPO = "kalavai-client"
GITHUB_TEMPLATE_PATH = "templates"
USER_NODE_LABEL_KEY = "user_node_label"
CLUSTER_IP_KEY = "cluster_ip"
CLUSTER_TOKEN_KEY = "cluster_token"
NODE_NAME_KEY = "node_name"
PUBLIC_LOCATION_KEY = "public_location"
CLUSTER_NAME_KEY = "cluster_name"
AUTH_KEY = "watcher_admin_key"
USER_ID_KEY = "kalavai_user_id"
WRITE_AUTH_KEY = "watcher_write_key"
NODE_ROLE_LABEL = "kalavai/role"
USER_API_KEY = "user_api_key"
READONLY_AUTH_KEY = "watcher_readonly_key"
WATCHER_SERVICE_KEY = "watcher_service"
WATCHER_PORT_KEY = "watcher_port"
WATCHER_IMAGE_TAG_KEY = "watcher_image_tag"
KALAVAI_API_URL_KEY = "kalavai_api_url"
KALAVAI_API_KEY_KEY = "kalavai_api_key"
ADMIN_TOKEN_KEY = "admin_token"
USER_TOKEN_KEY = "user_token"
WORKER_TOKEN_KEY = "worker_token"
ENDPOINT_PORTS_KEY = "endpoint_ports"
TEMPLATE_ID_FIELD = "id_field"
TEMPLATE_ID_KEY = "deployment_id"
MANDATORY_TOKEN_FIELDS = [
    CLUSTER_IP_KEY,
    CLUSTER_TOKEN_KEY,
    CLUSTER_NAME_KEY,
    AUTH_KEY,
    WATCHER_SERVICE_KEY,
    PUBLIC_LOCATION_KEY
]
MANDATORY_POOLCONFIG_FIELDS = [
    SERVER_IP_KEY,
    AUTH_KEY,
    WATCHER_SERVICE_KEY,
    NODE_NAME_KEY,
    CLUSTER_NAME_KEY,
    PUBLIC_LOCATION_KEY
]

KALAVAI_AUTH = KalavaiAuth(
    auth_service_url="dummy_url",
    auth_service_key="dummy_key",
    user_cookie_file=USER_COOKIE
)


####### Methods to check OS compatibility ########
def check_gpu_drivers():
    value = run_cmd("nvidia-smi", hide_output=True)
    return len(value.decode("utf-8")) == 0

def get_max_gpus():
    try:
        has_gpus = check_gpu_drivers()
        if has_gpus:
            return int(run_cmd("nvidia-smi -L | wc -l").decode())
        else:
            return 0
    except Exception:
        return 0

def is_storage_compatible():
    """
    Raw method to determine if running node is compatible with PVC (longhorn)

    Exclude: WSL
    """
    try:
        import platform
        if "windows" in platform.system().lower():
            return True
        flagged = any([
            "microsoft" in run_cmd("cat /proc/version").decode().lower()
        ])
        return not flagged
    except Exception:
        return False
################

def parse_key_value_pairs(input_str: str) -> dict:
    """Parse key=value pairs from a string into a dictionary.
    
    Args:
        input_str: String containing key=value pairs separated by commas
        
    Returns:
        Dictionary with parsed key-value pairs
        
    Raises:
        ValueError: If any pair is not in key=value format
    """
    if not input_str.strip():
        return {}
    
    result = {}
    for pair in input_str.split(','):
        pair = pair.strip()
        if not pair:
            continue
        if '=' not in pair:
            raise ValueError(f"Invalid key=value pair: '{pair}'. Expected format: key=value")
        key, value = pair.split('=', 1)
        result[key.strip()] = value.strip()
    return result

def extract_auth_token(headers):
    """
    Extract auth token. Valid headers:
        X-API-KEY: token
        X-API-Key: token
        Authorization: Bearer token
        authorization: Bearer token
    """
    #return headers.get("X-API-Key")
    bearer = None
    try:
        for header in ["Authorization", "authorization", "X-API-KEY", "X-API-Key"]:
            bearer = headers.get(header, None)
            if bearer is not None:
                break
        if bearer is not None and " " in bearer:
            return bearer.split()[-1]
        else:
            return bearer
    except Exception as e:
        return {"error": str(e)}


def generate_compose_config(
    role,
    node_name,
    mtu="",
    target_platform="amd64",
    write_to_file=True,
    node_ip_address="0.0.0.0",
    lb_ip_address=None,
    num_gpus=0,
    node_labels=None,
    pool_ip=None,
    vpn_token=None,
    pool_token=None,
    host_root_path=None,
    watcher_api_url=None,
    watcher_api_key=None,
    kalavai_api_port=49152,
    kalavai_api_key=None,
    kalavai_api_version=None,
    **kwargs # extra parameters
):
    if node_labels is not None:
        node_labels = " ".join([f"--node-label {key}={value}" for key, value in node_labels.items()])
    rand_suffix = uuid.uuid4().hex[:8]

    compose_values = {
        "target_platform": target_platform,
        "user_path": user_path(""),
        "service_name": DEFAULT_CONTAINER_NAME,
        "vpn": vpn_token is not None,
        "vpn_name": DEFAULT_VPN_CONTAINER_NAME,
        "mtu": mtu,
        "node_ip_address": node_ip_address,
        "load_balancer_ip_address": lb_ip_address if lb_ip_address is not None else "",
        "pool_ip": pool_ip,
        "pool_token": pool_token,
        "vpn_token": vpn_token,
        "node_name": node_name,
        "command": role,
        "storage_enabled": "True",
        "num_gpus": num_gpus,
        "user_local_path": os.path.expanduser("~"),
        "random_suffix": rand_suffix,
        "node_labels": node_labels,
        "flannel_iface": DEFAULT_FLANNEL_IFACE if vpn_token is not None else "",
        "user_id": load_user_id(),
        "host_root_path": host_root_path,
        "watcher_api_url": watcher_api_url,
        "watcher_api_key": watcher_api_key,
        "kalavai_api_port": kalavai_api_port,
        "kalavai_api_key": kalavai_api_key,
        "kalavai_api_image_version": kalavai_api_version if kalavai_api_version is not None else kalavai_client.__version__,
        "runner_version": KUBE_VERSION if KUBE_VERSION is not None else "latest"
    }
    for key, value in kwargs.items():
        print(f"Injecting value to compose config: {key}")
        compose_values[key] = value
    
    # generate local config files
    compose_yaml = load_template(
        template_path=DOCKER_COMPOSE_TEMPLATE,
        values=compose_values)
    if write_to_file:
        with open(USER_COMPOSE_FILE, "w") as f:
            f.write(compose_yaml)
    return compose_yaml


def load_server_info(data_key, file):
    try:
        with open(file, "r") as f:
            return json.load(f)[data_key]
    except Exception as e:
        print(f"Warning: error when loading server info: {str(e)}")
        return None

def load_user_session():
    if KALAVAI_USER_ID is None:
        user_id = KALAVAI_AUTH.load_user_session()
    else:
        user_id = KALAVAI_USER_ID
    return user_id

def load_user_id():
    if KALAVAI_USER_ID is None:
        user_id = KALAVAI_AUTH.get_user_id()
    else:
        user_id = KALAVAI_USER_ID
    return user_id

def validate_poolconfig(poolconfig_file):
    if not Path(poolconfig_file).is_file():
        return False
    with open(poolconfig_file, "r") as f:
        data = json.load(f)
    for field in MANDATORY_POOLCONFIG_FIELDS:
        if field not in data:
            return False
    return True

def run_cmd(command, hide_output=False):
    try:
        import platform
        if "windows" in platform.system().lower():
            if hide_output:
                command = command + " > $nul 2>&1"
            return_value = subprocess.check_output(command, shell=True)
        else:
            if hide_output:
                command = command + " >/dev/null 2>&1"
            return_value = subprocess.check_output(command, shell=True, executable="/bin/bash")
        return return_value
    except OSError as error:
        return error # for exit code
    except subprocess.CalledProcessError as e:
        raise Exception(f"Error when running: {command}")

def leave_vpn(container_name):
    try:
        vpns = json.loads(run_cmd(f"{CONTAINER_CMD} exec {container_name} netclient list").decode())
        left_vpns = [vpn['network'] for vpn in vpns]
        for vpn in left_vpns:
            run_cmd(f"{CONTAINER_CMD} exec {container_name} netclient leave {vpn}")
        return left_vpns
    except Exception:
        return None
    
def has_api_details():
    """
    Check that the local machine has credentials that point to a
    remote or local kalavai API.

    Required when using the CLI
    """
    return all([cred is not None for cred in [
        load_server_info(data_key=KALAVAI_API_URL_KEY, file=USER_LOCAL_SERVER_FILE),
        load_server_info(data_key=KALAVAI_API_KEY_KEY, file=USER_LOCAL_SERVER_FILE)
    ]])

    
def request_to_api(
    method,
    endpoint,
    timeout=60,
    **kwargs
):
    """
    Calls to the Kalavai backend API
    
    Could be local or remote, reference in the server_creds file
    """
    api_url = load_server_info(data_key=KALAVAI_API_URL_KEY, file=USER_LOCAL_SERVER_FILE)
    api_key = load_server_info(data_key=KALAVAI_API_KEY_KEY, file=USER_LOCAL_SERVER_FILE)

    headers = {
        "X-API-KEY": api_key
    }

    response = requests.request(
        method=method,
        url=f"{api_url}{endpoint}",
        headers=headers,
        timeout=timeout,
        **kwargs
    )
    try:
        result = response.json()
        return result
    except Exception as e:
        raise ValueError(f"Error with HTTP request: {response.text}\n{str(e)}")


def request_to_server(
    method,
    endpoint,
    server_creds,
    data=None,
    params=None,
    force_url=None,
    force_key=None,
    user_cookie=None,
    timeout=60
):
    if force_url is None:
        service_url = load_server_info(data_key=WATCHER_SERVICE_KEY, file=server_creds)
    else:
        service_url = force_url
    
    if force_key is None:
        auth_key = load_server_info(data_key=AUTH_KEY, file=server_creds)
    else:
        auth_key = force_key

    headers = {
        "X-API-KEY": auth_key
    }

    headers["USER-KEY"] = load_server_info(data_key=USER_API_KEY, file=server_creds)
    user_id = load_user_id()
    if user_id is not None:
        headers["USER"] = user_id

    response = requests.request(
        method=method,
        url=f"http://{service_url}{endpoint}",
        json=data,
        params=params,
        headers=headers,
        timeout=timeout
    )
    try:
        result = response.json()
        return result
    except Exception as e:
        raise ValueError(f"Error with HTTP request: {response.text}\n{str(e)}")


def generate_table(columns, rows, end_sections=None):

    table = Table(show_header=True, header_style="bold white")
    [table.add_column(col, overflow="fold") for col in columns]
    for idx, row in enumerate(rows):
        table.add_row(*row, end_section=end_sections and idx in end_sections)

    return table

def store_server_info(
    server_ip,
    auth_key,
    watcher_service,
    file,
    node_name,
    cluster_name,
    readonly_auth_key=None,
    write_auth_key=None,
    public_location=None,
    user_api_key=None,
    kalavai_api_url="localhost:49152",
    kalavai_api_key=None,
    cluster_token=None,
):
    with open(file, "w") as f:
        json.dump({
            SERVER_IP_KEY: server_ip,
            AUTH_KEY: auth_key,
            READONLY_AUTH_KEY: readonly_auth_key,
            WRITE_AUTH_KEY: write_auth_key,
            WATCHER_SERVICE_KEY: watcher_service,
            NODE_NAME_KEY: node_name,
            CLUSTER_NAME_KEY: cluster_name,
            CLUSTER_TOKEN_KEY: cluster_token,
            PUBLIC_LOCATION_KEY: public_location,
            USER_API_KEY: user_api_key,
            KALAVAI_API_URL_KEY: kalavai_api_url,
            KALAVAI_API_KEY_KEY: kalavai_api_key
        }, f)
    return True

def populate_template(template_str, values_dict):
    return Template(template_str).render(values_dict)

def escape_field(text):
    return re.sub('[^0-9a-z]+', '-', text.lower())

def load_template(template_path, values, default_values_path=None, force_defaults=False):

    if not Path(template_path).exists():
        raise FileNotFoundError(f"{template_path} does not exist")
    with open(template_path, 'r') as f:
        yaml_template = "".join(f.readlines())
    
    # substitute missing values with defaults
    if default_values_path is not None:
        with open(default_values_path, 'r') as f:
            default_values = yaml.safe_load(f)
        for default in default_values:
            if default["name"] == TEMPLATE_ID_FIELD:
                if default["default"] not in values:
                    raise ValueError(f"Key value '{default['default']}' missing from values")
                values[TEMPLATE_ID_KEY] = escape_field(values[default["default"]])
                continue
            if force_defaults or default["name"] not in values:
                values[default['name']] = default['default']
        
    return populate_template(template_str=yaml_template, values_dict=values)


def user_confirm(question: str, options: list, multiple: bool=False) -> int:
    try:
        print(question)
        [print(f"{idx}) {option}") for idx, option in enumerate(options)]
        reply = str(input())
        if multiple:
            if "," in reply:
                selection = reply.split(",")
                cast_selection = [int(s) for s in selection]
                if all([s >= 0 and s < len(options) for s in cast_selection]):
                    return cast_selection
            else:
                reply = int(reply)
                if reply >= 0 and reply <= len(options):
                    return [reply]
        else:
            reply = int(reply)
            if reply >= 0 and reply <= len(options):
                return reply

    except Exception:
        return None
    return None

def generate_join_token(cluster_ip, cluster_token, cluster_name, auth_key, watcher_service, public_location):
    data = {
        CLUSTER_IP_KEY: cluster_ip,
        CLUSTER_NAME_KEY: cluster_name,
        CLUSTER_TOKEN_KEY: cluster_token,
        AUTH_KEY: auth_key,
        WATCHER_SERVICE_KEY: watcher_service,
        PUBLIC_LOCATION_KEY: public_location
    }
    return encode_dict(data=data)

def encode_dict(data: dict):
    base64_str = base64.b64encode(json.dumps(data).encode())
    return base64_str.decode()

def decode_dict(str_data: str):
    return json.loads(base64.b64decode(str_data.encode()))

def safe_remove(filepath, force=True):
    if not os.path.exists(filepath):
        return
    try:
        if os.path.isfile(filepath):
            os.remove(filepath)
        if os.path.isdir(filepath):
            shutil.rmtree(filepath)
        return
    except Exception:
        pass

    if force:
        try:
            run_cmd(f"rm -rf {filepath}")
        except Exception:
            pass


def parse_delta_to_datetime(delta_str: str) -> datetime:
    """
    Parse a delta time string to a datetime object.
    
    Args:
        delta_str: Delta time string (e.g., "24h", "3d", "7d", "15d")
        
    Returns:
        Datetime object representing the time delta from now
        
    Raises:
        ValueError: If delta format is invalid
    """
    now = datetime.now()
    
    # Handle "now" as a special case
    if delta_str == "now":
        return now
    
    # Parse delta format
    if delta_str.endswith('h'):
        hours = int(delta_str[:-1])
        return now - timedelta(hours=hours)
    elif delta_str.endswith('d'):
        days = int(delta_str[:-1])
        return now - timedelta(days=days)
    elif delta_str.endswith('m'):
        minutes = int(delta_str[:-1])
        return now - timedelta(minutes=minutes)
    elif delta_str.endswith('s'):
        seconds = int(delta_str[:-1])
        return now - timedelta(seconds=seconds)
    else:
        raise ValueError(f"Invalid delta format: {delta_str}. Expected formats: '24h', '3d', etc.")


def datetime_to_delta(dt: datetime) -> str:
    """
    Convert a datetime to a delta time string from now.
    
    Args:
        dt: Datetime object in the past
        
    Returns:
        Delta time string (e.g., "24h", "3d", "15d")
        
    Raises:
        ValueError: If datetime is in the future
    """
    now = datetime.now()
    
    # Handle timezone awareness - if dt is timezone-aware, make now also timezone-aware
    if dt.tzinfo is not None:
        now = now.replace(tzinfo=dt.tzinfo)
    elif dt.tzinfo is None and now.tzinfo is not None:
        dt = dt.replace(tzinfo=now.tzinfo)
    
    if dt > now:
        raise ValueError("Cannot convert future datetime to delta")
    
    delta = now - dt
    
    # Choose the most appropriate unit
    if delta.days >= 1:
        return f"{delta.days}d"
    elif delta.seconds >= 3600:
        hours = delta.seconds // 3600
        return f"{hours}h"
    elif delta.seconds >= 60:
        minutes = delta.seconds // 60
        return f"{minutes}m"
    else:
        return f"{delta.seconds}s"


def apply_cutoff_date_delta(start_time: str, cutoff_date: str) -> str:
    """
    Apply cutoff date limitation to delta time string or timestamp.
    
    Args:
        start_time: Original start time as delta string (e.g., "24h", "3d") or ISO timestamp
        cutoff_date: Cutoff date in ISO format
        
    Returns:
        The delta string representing the later of start_time or cutoff_date
        
    Raises:
        ValueError: If date parsing fails
    """
    if cutoff_date is None:
        return start_time  
    
    try:
        # Parse cutoff date
        cutoff_dt = datetime.fromisoformat(cutoff_date)
        
        # Determine input type and parse accordingly
        if _is_delta_string(start_time):
            # Input is delta string
            start_dt = parse_delta_to_datetime(start_time)
        else:
            # Input is timestamp
            start_dt = datetime.fromisoformat(start_time)
        
        # Ensure both datetimes have the same timezone awareness
        if start_dt.tzinfo is None and cutoff_dt.tzinfo is not None:
            start_dt = start_dt.replace(tzinfo=cutoff_dt.tzinfo)
        elif start_dt.tzinfo is not None and cutoff_dt.tzinfo is None:
            cutoff_dt = cutoff_dt.replace(tzinfo=start_dt.tzinfo)
        
        # Use the later date
        if cutoff_dt > start_dt:
            new_delta = datetime_to_delta(cutoff_dt)
            print(f"Overriding start_time from {start_time} to {new_delta} (cutoff: {cutoff_date})")
            return new_delta
        else:
            # Return original if it was delta, or convert timestamp to delta
            if _is_delta_string(start_time):
                return start_time
            else:
                return datetime_to_delta(start_dt)
    except ValueError as e:
        raise ValueError(f"Failed to parse dates for cutoff comparison: {e}")


def _is_delta_string(time_str: str) -> bool:
    """
    Check if a string is a delta time format.
    
    Args:
        time_str: Time string to check
        
    Returns:
        True if it's a delta string (e.g., "24h", "3d"), False if it's a timestamp
    """
    if time_str == "now":
        return True
    
    # Check for common delta patterns
    delta_patterns = [
        r'^\d+h$',   # hours: 24h, 1h, 12h
        r'^\d+d$',   # days: 3d, 1d, 7d
        r'^\d+m$',   # minutes: 30m, 5m
        r'^\d+s$',   # seconds: 45s, 10s
    ]
    
    return any(re.match(pattern, time_str) for pattern in delta_patterns)
