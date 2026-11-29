import yaml
import time
from collections import defaultdict
import uuid
import socket
import ipaddress
import netifaces as ni
from urllib.parse import urlparse

from kalavai_client.cluster import CLUSTER
from kalavai_client.utils import (
    NODE_ROLE_LABEL,
    generate_join_token,
    load_user_id,
    request_to_server,
    load_server_info,
    decode_dict,
    generate_compose_config,
    store_server_info,
    run_cmd,
    leave_vpn,
    safe_remove,
    load_template,
    is_storage_compatible,
    get_max_gpus,
    NODE_NAME_KEY,
    MANDATORY_TOKEN_FIELDS,
    PUBLIC_LOCATION_KEY,
    CLUSTER_IP_KEY,
    CLUSTER_NAME_KEY,
    AUTH_KEY,
    USER_ID_KEY,
    WATCHER_SERVICE_KEY,
    CLUSTER_TOKEN_KEY,
    READONLY_AUTH_KEY,
    WRITE_AUTH_KEY,
    WATCHER_PORT_KEY,
    WATCHER_SERVICE_KEY,
    WATCHER_IMAGE_TAG_KEY,
    USER_NODE_LABEL_KEY,
    KALAVAI_API_URL_KEY,
    KALAVAI_API_KEY_KEY,
    KALAVAI_AUTH
)
from kalavai_client.env import (
    USER_COOKIE,
    USER_LOCAL_SERVER_FILE,
    TEMPLATE_ID_LABEL,
    CORE_SERVICE_LABEL,
    SERVER_IP_KEY,
    USER_COMPOSE_FILE,
    DEFAULT_VPN_CONTAINER_NAME,
    CONTAINER_HOST_PATH,
    USER_VPN_COMPOSE_FILE,
    USER_HELM_APPS_FILE,
    USER_KUBECONFIG_FILE,
    USER_TEMPLATES_FOLDER,
    USER_WORKSPACE_TEMPLATE,
    DEFAULT_USER_WORKSPACE_VALUES,
    STORAGE_CLASS_LABEL,
    USER_NODE_LABEL,
    DEFAULT_WATCHER_PORT,
    HELM_APPS_FILE,
    POOL_CONFIG_TEMPLATE,
    FORBIDEDEN_IPS,
    DEFAULT_POOL_CONFIG_TEMPLATE,
    FORCE_WATCHER_API_URL,
    FORCE_WATCHER_API_KEY_URL,
    KALAVAI_TEMPLATE_REPOSITORIES,
    CONTAINER_CMD,
    NODE_LABEL_PREFIX
    
)
from kalavai_client.api_models import (
    GPU,
    Job,
    Service,
    TokenType,
    DeviceStatus
)



def is_watcher_alive(server_creds=USER_LOCAL_SERVER_FILE, user_cookie=USER_COOKIE, timeout=30):
    try:
        request_to_server(
            force_url=FORCE_WATCHER_API_URL,
            force_key=FORCE_WATCHER_API_KEY_URL,
            method="get",
            endpoint="/v1/health",
            data=None,
            server_creds=server_creds,
            user_cookie=user_cookie,
            timeout=timeout
        )
    except Exception as e:
        print(str(e))
        return False
    return True

def set_schedulable(schedulable, node_names):
    """
    Delete job in the cluster
    """
    # deploy template with kube-watcher
    data = {
        "schedulable": str(schedulable),
        "node_names": node_names
    }
    try:
        res = request_to_server(
            force_url=FORCE_WATCHER_API_URL,
            force_key=FORCE_WATCHER_API_KEY_URL,
            method="post",
            endpoint="/v1/set_node_schedulable",
            data=data,
            server_creds=USER_LOCAL_SERVER_FILE,
            user_cookie=USER_COOKIE
        )
        if res is not None and "detail" in res:
            return {"error": res["detail"]}
        else:
            return {"result": res}
    except Exception as e:
        return {"error": f"Error when connecting to kalavai service: {str(e)}"}

def init_user_workspace(user_id=None, node_name=None, force_namespace=None):
    
    # load template config and populate with values
    sidecar_template_yaml = load_template(
        template_path=USER_WORKSPACE_TEMPLATE,
        values={},
        default_values_path=DEFAULT_USER_WORKSPACE_VALUES)

    try:
        data = {"config": sidecar_template_yaml}
        if force_namespace is not None:
            data["force_namespace"] = force_namespace
        if user_id is not None:
            data["user_id"] = user_id
        if node_name is not None:
            data["node_name"] = node_name
        result = request_to_server(
            force_url=FORCE_WATCHER_API_URL,
            force_key=FORCE_WATCHER_API_KEY_URL,
            method="post",
            endpoint="/v1/create_user_space",
            data=data,
            server_creds=USER_LOCAL_SERVER_FILE,
            user_cookie=USER_COOKIE
        )
        return {"success"}
    except Exception as e:
        return {"error": f"Error when connecting to kalavai service: {str(e)}"}

def check_seed_compatibility():
    """Check required packages to start pools"""
    logs = []
    try:
        run_cmd(f"{CONTAINER_CMD} ps", hide_output=True)
    except:
        logs.append(f"[red]{CONTAINER_CMD} not installed. Install instructions:\n")
        logs.append("   Windows / Linux / MacOS: https://docs.docker.com/engine/install/\n")
    
    return {"issues": logs}

def check_worker_compatibility():
    """Check required packages to join pools"""
    logs = []
    try:
        run_cmd(f"{CONTAINER_CMD} ps", hide_output=True)
    except:
        logs.append(f"[red]{CONTAINER_CMD} not installed. Install instructions:\n")
        logs.append("   Windows / Linux / MacOS: https://docs.docker.com/engine/install/\n")
    
    return {"issues": logs}

def get_ip_addresses(subnet=None):
    ips = []
    retry = 3
    while len(ips) == 0:
        for iface in ni.interfaces():
            try:
                ip = ni.ifaddresses(iface)[ni.AF_INET][0]['addr']
                if ip in FORBIDEDEN_IPS:
                    continue
                if subnet is None or ipaddress.ip_address(ip) in ipaddress.ip_network(subnet):
                    ips.append(ip)
            except:
                pass
        time.sleep(2)
        retry -= 1
        if retry < 0:
            raise ValueError(f"No IPs available on subnet {subnet}")
    return ips

def fetch_resources(node_names: list[str]=None, node_labels: dict[str, str]=None, detailed: bool = False):
    data = {
        "node_names": node_names,
        "node_labels": node_labels,
        "detailed": detailed
    }
    try:
        total = request_to_server(
            force_url=FORCE_WATCHER_API_URL,
            force_key=FORCE_WATCHER_API_KEY_URL,
            method="post",
            endpoint="/v1/get_cluster_total_resources",
            data=data,
            server_creds=USER_LOCAL_SERVER_FILE,
            user_cookie=USER_COOKIE
        )
        available = request_to_server(
            force_url=FORCE_WATCHER_API_URL,
            force_key=FORCE_WATCHER_API_KEY_URL,
            method="post",
            endpoint="/v1/get_cluster_available_resources",
            data=data,
            server_creds=USER_LOCAL_SERVER_FILE,
            user_cookie=USER_COOKIE
        )
    except Exception as e:
        return {"error": str(e)}
        
    return {"total": total, "available": available}

def get_compute_usage(
    start_time: int,
    end_time: int,
    node_names: list[str]=None,
    namespaces: list[str]=None,
    node_labels: list[str]=None,
    step_seconds: int=3600
):
    data = {
        "node_names": node_names,
        "namespaces": namespaces,
        "start_time": start_time,
        "end_time": end_time,
        "node_labels": node_labels,
        "step_seconds": step_seconds
    }
    try:
        data = request_to_server(
            force_url=FORCE_WATCHER_API_URL,
            force_key=FORCE_WATCHER_API_KEY_URL,
            method="post",
            data=data,
            endpoint="/v1/fetch_compute_usage",
            server_creds=USER_LOCAL_SERVER_FILE,
            user_cookie=USER_COOKIE
        )
        return data
    except Exception as e:
        return {"error": str(e)}

def get_nodes_metrics(
    start_time: int,
    end_time: int,
    node_names: list[str]=None,
    node_labels: list[str]=None,
    aggregate_results: bool=True,
    resources: list[str]=["amd_com_gpu", "nvidia_com_gpu"],
    namespaces: list[str]=None,
    step="1h"
):
    data = {
        "node_names": node_names,
        "start_time": start_time,
        "end_time": end_time,
        "node_labels": node_labels,
        "resources": resources,
        "step": step,
        "aggregate_results": aggregate_results,
        "namespaces": namespaces
    }
    try:
        data = request_to_server(
            force_url=FORCE_WATCHER_API_URL,
            force_key=FORCE_WATCHER_API_KEY_URL,
            method="post",
            data=data,
            endpoint="/v1/fetch_nodes_stats",
            server_creds=USER_LOCAL_SERVER_FILE,
            user_cookie=USER_COOKIE
        )
        return data
    except Exception as e:
        return {"error": str(e)}

def get_user_spaces():

    try:
        data = request_to_server(
            force_url=FORCE_WATCHER_API_URL,
            force_key=FORCE_WATCHER_API_KEY_URL,
            method="get",
            endpoint="/v1/get_available_user_spaces",
            server_creds=USER_LOCAL_SERVER_FILE,
            user_cookie=USER_COOKIE
        )
        return data
    except Exception as e:
        return {"error": str(e)}
    
def get_space_quota(space_name):

    try:
        data = request_to_server(
            force_url=FORCE_WATCHER_API_URL,
            force_key=FORCE_WATCHER_API_KEY_URL,
            method="get",
            endpoint="/v1/get_space_quota",
            params={"user_id": space_name},
            server_creds=USER_LOCAL_SERVER_FILE,
            user_cookie=USER_COOKIE
        )
        return data
    except Exception as e:
        return {"error": str(e)}
    
def set_space_quota(user_id: str, quota: dict, labels: dict[str, str]=None):

    quota_request = {
        "user_id": user_id,
        "quota": quota,
        "labels": labels
    }
    try:
        data = request_to_server(
            force_url=FORCE_WATCHER_API_URL,
            force_key=FORCE_WATCHER_API_KEY_URL,
            method="post",
            endpoint="/v1/set_space_quota",
            data=quota_request,
            server_creds=USER_LOCAL_SERVER_FILE,
            user_cookie=USER_COOKIE
        )
        return data
    except Exception as e:
        return {"error": str(e)}

def set_user_space_secret(user_id: str, data: dict):
    data_request = {
        "force_namespace": user_id,
        "name": "user-data",
        "data": data
    }
    try:
        result = request_to_server(
            force_url=FORCE_WATCHER_API_URL,
            force_key=FORCE_WATCHER_API_KEY_URL,
            method="post",
            endpoint="/v1/create_or_update_user_data",
            data=data_request,
            server_creds=USER_LOCAL_SERVER_FILE,
            user_cookie=USER_COOKIE
        )
        return result
    except Exception as e:
        return {"error": str(e)}

def fetch_user_space_secret(user_id: str):
    data_request = {
        "force_namespace": user_id,
        "name": "user-data"
    }
    try:
        result = request_to_server(
            force_url=FORCE_WATCHER_API_URL,
            force_key=FORCE_WATCHER_API_KEY_URL,
            method="post",
            endpoint="/v1/fetch_user_data",
            data=data_request,
            server_creds=USER_LOCAL_SERVER_FILE,
            user_cookie=USER_COOKIE
        )
        # extract data
        if "error" in result:
            return {"data": {}, "error": result["error"]}
        # expected format: 
        # {
        #   'name': 'user-data', 
        #   'namespace': 'default', 
        #   'type': 'Secret', 
        #   'data': {'HF_TOKEN': 'XXXX'}, 
        #   'created_at': '2026-04-12T19:25:09+00:00'
        # }
        return result
    except Exception as e:
        return {"error": str(e)}

def delete_user_space(user_id: str):

    data = {
        "force_namespace": user_id,
    }
    try:
        data = request_to_server(
            force_url=FORCE_WATCHER_API_URL,
            force_key=FORCE_WATCHER_API_KEY_URL,
            method="post",
            endpoint="/v1/delete_user_space",
            data=data,
            server_creds=USER_LOCAL_SERVER_FILE,
            user_cookie=USER_COOKIE
        )
        return data
    except Exception as e:
        return {"error": str(e)}

def fetch_template_data(name):

    return {
        "values": fetch_template_values(name),
        "metadata": fetch_template_metadata(name),
        "schema": fetch_template_schema(name)
    }

def update_local_repositories(helm_repos=KALAVAI_TEMPLATE_REPOSITORIES):

    try:
        for name, url in helm_repos:
            # 1. add repos
            request_to_server(
                force_url=FORCE_WATCHER_API_URL,
                force_key=FORCE_WATCHER_API_KEY_URL,
                method="post",
                endpoint="/v1/helm_add_repo",
                data={
                    "name": name,
                    "url": url
                },
                server_creds=USER_LOCAL_SERVER_FILE,
                user_cookie=USER_COOKIE
            )
        # 2. update them
        data = request_to_server(
            force_url=FORCE_WATCHER_API_URL,
            force_key=FORCE_WATCHER_API_KEY_URL,
            method="post",
            endpoint="/v1/helm_update",
            server_creds=USER_LOCAL_SERVER_FILE,
            user_cookie=USER_COOKIE
        )
        return data      
    except Exception as e:
        return {"error": str(e)}

def fetch_template_values(template_name):
    try:
        data = request_to_server(
            force_url=FORCE_WATCHER_API_URL,
            force_key=FORCE_WATCHER_API_KEY_URL,
            method="get",
            endpoint="/v1/helm_show_values",
            params={"chart_name": template_name},
            server_creds=USER_LOCAL_SERVER_FILE,
            user_cookie=USER_COOKIE
        )
        return data
    except Exception as e:
        return {"error": str(e)}
    
def fetch_template_schema(template_name):
    try:
        data = request_to_server(
            force_url=FORCE_WATCHER_API_URL,
            force_key=FORCE_WATCHER_API_KEY_URL,
            method="get",
            endpoint="/v1/helm_pull_schema",
            params={"chart_name": template_name},
            server_creds=USER_LOCAL_SERVER_FILE,
            user_cookie=USER_COOKIE
        )
        return data
    except Exception as e:
        return {"error": str(e)}
    
def fetch_template_metadata(template_name):
    try:
        data = request_to_server(
            force_url=FORCE_WATCHER_API_URL,
            force_key=FORCE_WATCHER_API_KEY_URL,
            method="get",
            endpoint="/v1/helm_show_chart",
            params={"chart_name": template_name},
            server_creds=USER_LOCAL_SERVER_FILE,
            user_cookie=USER_COOKIE
        )
        return data
    except Exception as e:
        return {"error": str(e)}

def fetch_job_templates(repo=None, statuses=None):
    # TODO: switch to using helm_show_chart in bulk and filter in watcher
    if repo is not None:
        repos = [repo]
    else:
        repos, urls = zip(*KALAVAI_TEMPLATE_REPOSITORIES)
    try:
        templates = []
        for repo in repos:
            data = request_to_server(
                force_url=FORCE_WATCHER_API_URL,
                force_key=FORCE_WATCHER_API_KEY_URL,
                method="get",
                endpoint="/v1/helm_repo_search",
                params={"term": repo},
                server_creds=USER_LOCAL_SERVER_FILE,
                user_cookie=USER_COOKIE
            )
            templates.extend(data)
        return templates
    except Exception as e:
        return {"error": str(e)}

def fetch_job_names():
    data_groups = [
        {
            "group": "batch.volcano.sh",
            "api_version": "v1alpha1",
            "plural": "jobs"
        },
        {
            "group": "ray.io",
            "api_version": "v1",
            "plural": "rayclusters"
        }
    ]
    try:
        all_jobs = []
        for data in data_groups:
            jobs = request_to_server(
                force_url=FORCE_WATCHER_API_URL,
                force_key=FORCE_WATCHER_API_KEY_URL,
                method="post",
                endpoint="/v1/get_objects_of_type",
                data=data,
                server_creds=USER_LOCAL_SERVER_FILE,
                user_cookie=USER_COOKIE
            )
            for ns, ds in jobs.items():
                all_jobs.extend([Job(owner=ns, name=d["metadata"]["labels"][TEMPLATE_ID_LABEL]) for d in ds["items"]])
            
    except Exception as e:
        return {"error": str(e)}
    
    return all_jobs  

def fetch_job_details(force_namespace=None):
    """Get jobs overview details (status and services)"""
    job_details = []
    # fetch all details at once
    data = {"labels": [TEMPLATE_ID_LABEL]}
    if force_namespace is not None:
        data["force_namespace"] = force_namespace
    result = request_to_server(
        force_url=FORCE_WATCHER_API_URL,
        force_key=FORCE_WATCHER_API_KEY_URL,
        method="post",
        endpoint="/v1/get_jobs_overview",
        data=data,
        server_creds=USER_LOCAL_SERVER_FILE,
        user_cookie=USER_COOKIE)
    
    for namespace, deployments in result.items():
        """"""
        for job_id, job in deployments.items():
            workers_status = defaultdict(int)
            workers = ""
            restart_counts = 0
            host_nodes = set()
            job_name = job.get("metadata", {}).get("name", job_id)
            # parse pods
            job_status = job.get("status", {})
            if "pods" in job_status and job_status["pods"] is not None:
                for name, values in job_status["pods"].items():
                    restart_counts = values["restarts"]
                    workers_status[values["phase"]] += 1
                    # get nodes involved in deployment (needs kubewatcher)
                    if "nodeName" in values and values["nodeName"] is not None:
                        host_nodes.add(values["nodeName"])
                workers = "\n".join([f"{k}: {v}" for k, v in workers_status.items()])
                if restart_counts > 0:
                    workers += f"\n({restart_counts} restart)"
            else:
                print("Skip pods")
            # parse services
            endpoints = {}
            # TODO: for client-pools, this value won't be in the server file
            endpoint_address = urlparse(load_server_info(data_key=KALAVAI_API_URL_KEY, file=USER_LOCAL_SERVER_FILE)).hostname
            if "services" in job_status and job_status["services"] is not None:
                for name, values in job_status["services"].items():
                    for i, port in enumerate(values["ports"]):
                        if "name" not in port:
                            endpoint_name = f"port-{name}-{i}"
                        else:
                            # avoid name clash across multiple ports / services
                            if port['name'] in endpoints:
                                endpoint_name = f"{name}-{port['name']}"
                            else:
                                endpoint_name = port["name"]
                        active_port = port["nodePort"] if "nodePort" in port else port["targetPort"]
                        target_port = port["targetPort"]
                        endpoints[endpoint_name] = {
                            "port": active_port,
                            "address": endpoint_address,
                            "link": f"http://{endpoint_address}:{active_port}"
                        }
                        #  add internal address (service name + namespace + port) for internal access
                        endpoints[f"{endpoint_name}-internal"] = {
                            "port": target_port,
                            "address": f"{name}.{namespace}.svc",
                            "link": f"http://{name}.{namespace}:{target_port}"
                        }
            else:
                print("Skip service")
            # parse ingresses
            if "ingress" in job_status and job_status["ingress"] is not None:
                for ingress_name, hosts in job_status["ingress"].items():
                    for i, host_config in enumerate(hosts):
                        path = host_config.get('path', '')
                        endpoint_name = f"{host_config['address']}{path}"
                        endpoints[endpoint_name] = {
                            "port": host_config['backendService']['port'],
                            "address": f"{host_config['address']}",
                            "link": f"https://{host_config['address']}{path}"
                        }
            #urls = [f"http://{endpoint_address}:{node_port}" for node_port in node_ports]
            if len(workers_status) == 0:
                status = "pending"
            elif all(["Running" == stat for stat in workers_status]):
                status = "running"
            elif any([st in workers_status for st in ["Failed"]]):
                status = "error"
            elif all([st in workers_status for st in ["Pending"]]):
                status = "pending"
            elif all([st in workers_status for st in ["Succeeded", "Completed"]]):
                status = "completed"
            else:
                status = "working"
            # parse suspend state (set in job spec/details by watcher; check several shapes)
            job_spec = job.get("spec", {})
            job_status_raw = job.get("status", {})
            suspended = bool(
                job_spec.get("suspend", False)
                or job_status_raw.get("suspend", False)
                or job.get("suspend", False)
            )
            if suspended:
                status = "suspended"
            job_details.append(
                Job(
                    job_id=job_id,
                    spec=job_spec,
                    conditions=job.get("status", {}),
                    owner=namespace,
                    name=job_name,
                    workers=workers,
                    endpoint=endpoints,
                    status=str(status),
                    host_nodes="\n".join(host_nodes),
                    suspended=suspended,
                    template=job_spec.get("template", {}).get("chart", ""),
                    labels=job.get("labels", {}) or {})
            )
    return job_details

def deploy_job(
    job_name,
    template_name,
    template_repo,
    values_dict,
    template_version=None,
    priority="user-spot-priority",
    force_namespace=None,
    target_labels=None,
    target_labels_ops="AND",
    random_suffix=True,
    resources=None
):
    """Deploy a KalavaiJob template"""
    # deploy template with kube-watcher
    if "/" in template_name:
        index = template_name.find("/")
        template_repo = template_name[:index]
        template_name = template_name[index+1:]

    data = {
        "name": job_name,
        "template_repo": template_repo,
        "force_namespace": force_namespace,
        "template_chart": template_name,
        "template_values": values_dict,
        "template_version": template_version,
        "priority": priority,
        "target_labels": target_labels,
        "target_labels_ops": target_labels_ops,
        "random_suffix": random_suffix,
        "resources": resources
    }
    try:
        result = request_to_server(
            force_url=FORCE_WATCHER_API_URL,
            force_key=FORCE_WATCHER_API_KEY_URL,
            method="post",
            endpoint="/v1/deploy_template",
            data=data,
            server_creds=USER_LOCAL_SERVER_FILE,
            user_cookie=USER_COOKIE
        )
        return result
    except Exception as e:
        return {"error": str(e)}  

def update_job(
    job_name,
    spec,
    force_namespace=None
):
    # submit custom deployment
    data = {
        "name": job_name,
        "force_namespace": force_namespace,
        "spec": spec
    }

    try:
        result = request_to_server(
            force_url=FORCE_WATCHER_API_URL,
            force_key=FORCE_WATCHER_API_KEY_URL,
            method="post",
            endpoint="/v1/patch_template",
            data=data,
            server_creds=USER_LOCAL_SERVER_FILE,
            user_cookie=USER_COOKIE
        )
        return result
    except Exception as e:
        return {"error": str(e)}
    
def deploy_test_job(template_str, values_dict, default_values, target_labels=None, force_namespace=None):
    
    # submit custom deployment
    data = {
        "template": template_str,
        "template_values": values_dict,
        "default_values": default_values,
        "target_labels": target_labels
    }
    if force_namespace is not None:
        data["force_namespace"] = force_namespace

    try:
        result = request_to_server(
            force_url=FORCE_WATCHER_API_URL,
            force_key=FORCE_WATCHER_API_KEY_URL,
            method="post",
            endpoint="/v1/deploy_custom_job",
            data=data,
            server_creds=USER_LOCAL_SERVER_FILE,
            user_cookie=USER_COOKIE
        )
        return result
    except Exception as e:
        return {"error": str(e)}

def suspend_job(name, suspend, force_namespace=None):
    data = {
        "name": name,
        "force_namespace": force_namespace,
        "suspend": suspend
    }
    try:
        result = request_to_server(
            force_url=FORCE_WATCHER_API_URL,
            force_key=FORCE_WATCHER_API_KEY_URL,
            method="post",
            endpoint="/v1/suspend_template",
            data=data,
            server_creds=USER_LOCAL_SERVER_FILE,
            user_cookie=USER_COOKIE
        )
        return result
    except Exception as e:
        return {"error": str(e)}

def delete_job(name, force_namespace=None):
    data = {
        "name": name,
        "force_namespace": force_namespace
    }
    try:
        result = request_to_server(
            force_url=FORCE_WATCHER_API_URL,
            force_key=FORCE_WATCHER_API_KEY_URL,
            method="delete",
            endpoint="/v1/delete_template",
            data=data,
            server_creds=USER_LOCAL_SERVER_FILE,
            user_cookie=USER_COOKIE
        )
        return result
    except Exception as e:
        return {"error": str(e)}
    

def fetch_devices(node_labels=None):
    """Load devices status info for all hosts"""
    try:
        data = request_to_server(
            force_url=FORCE_WATCHER_API_URL,
            force_key=FORCE_WATCHER_API_KEY_URL,
            method="post",
            endpoint="/v1/fetch_nodes",
            data={"node_labels": node_labels},
            server_creds=USER_LOCAL_SERVER_FILE,
            user_cookie=USER_COOKIE
        )
        print("Devices from watcher: ", data)
        devices = []
        for node, status in data.items():
            devices.append(
                DeviceStatus(
                    name=node,
                    memory_pressure=status["MemoryPressure"],
                    disk_pressure=status["DiskPressure"],
                    pid_pressure=status["PIDPressure"],
                    ready=status["Ready"],
                    unschedulable=status["unschedulable"]
                )
            )
        return devices

    except Exception as e:
        return {"error": str(e)}

def fetch_job_logs(job_name, force_namespace=None, pod_name=None, tail=100):
    return fetch_pod_logs(
        labels={TEMPLATE_ID_LABEL: job_name},
        pod_name=pod_name,
        force_namespace=force_namespace,
        tail=tail
    )

def fetch_pool_services(force_namespace=None):
    data = {
        "labels": {CORE_SERVICE_LABEL: None},
        "force_namespace": force_namespace
    }
    try:
        # send tail as parameter (fetch only last _tail_ lines)
        data = request_to_server(
            force_url=FORCE_WATCHER_API_URL,
            force_key=FORCE_WATCHER_API_KEY_URL,
            method="post",
            endpoint="/v1/get_services_for_label",
            data=data,
            server_creds=USER_LOCAL_SERVER_FILE,
            user_cookie=USER_COOKIE
        )
        # parse services
        # info we need:
        # name
        # port number(s) only node ports
        # internal addresses (dns + nodeport)
        # external addresses (kalavai url + node ports)
        external_address = urlparse(load_server_info(data_key=KALAVAI_API_URL_KEY, file=USER_LOCAL_SERVER_FILE)).hostname
        all_services = defaultdict(list)
        for namespace, services in data.items():
            for service in services:
                name = service["metadata"]["name"]
                endpoints = defaultdict(dict)
                for port in service["spec"]["ports"]:
                    raw_name = port.get("name") or str(port["port"])
                    if raw_name in endpoints:
                        port_name = f"{name}-{raw_name}"
                    else:
                        port_name = raw_name
                    endpoints[port_name]["internal"] = f"http://{name}.{namespace}.svc:{port['port']}"
                    if "nodePort" in port:
                        endpoints[port_name]["external"] = f"{external_address}:{port['nodePort']}"


                all_services[namespace].append(
                    Service(
                        name=service["metadata"]["name"],
                        endpoints=endpoints
                    )
                )
        return  all_services


    except Exception as e:
        return {"error": str(e)}

def _extract_log_line(event):
    """Return (pod, line) from a watcher SSE event, tolerating field variants."""
    if not isinstance(event, dict):
        return None, None
    for key in ("log", "logs", "line", "message", "content", "output"):
        if key in event and event[key] not in (None, ""):
            value = event[key]
            if isinstance(value, list):
                value = "\n".join(str(v) for v in value)
            else:
                value = str(value)
            pod = event.get("pod") or event.get("pod_name") or event.get("name", "unknown")
            node = event.get("node_name") or event.get("node")
            return str(pod), value, node
    return None, None, None

def stream_pod_logs(labels, force_namespace=None, tail=100, follow=False, timeout=300):
    """Yield SSE log events from watcher POST /v1/stream_logs_for_label.

    Each yielded item is the parsed JSON dict of one SSE `data:` event
    (e.g. {"pod": ..., "log": ...} or status/end events).
    """
    import json
    import requests
    from kalavai_client.utils import load_user_id
    if FORCE_WATCHER_API_URL is None:
        service_url = load_server_info(data_key=WATCHER_SERVICE_KEY, file=USER_LOCAL_SERVER_FILE)
    else:
        service_url = FORCE_WATCHER_API_URL
    if FORCE_WATCHER_API_KEY_URL is None:
        auth_key = load_server_info(data_key=AUTH_KEY, file=USER_LOCAL_SERVER_FILE)
    else:
        auth_key = FORCE_WATCHER_API_KEY_URL
    headers = {"X-API-KEY": auth_key}
    payload = {"labels": labels, "tail_lines": tail, "follow": follow}
    if force_namespace is not None:
        payload["force_namespace"] = force_namespace
    with requests.post(
        f"http://{service_url}/v1/stream_logs_for_label",
        json=payload,
        headers=headers,
        stream=True,
        timeout=timeout,
    ) as response:
        if response.status_code != 200:
            raise ValueError(f"Error streaming logs: {response.status_code} {response.text[:500]}")
        buffer = ""
        for chunk in response.iter_content(chunk_size=1024, decode_unicode=True):
            if not chunk:
                continue
            buffer += chunk
            while "\n\n" in buffer:
                raw_event, buffer = buffer.split("\n\n", 1)
                lines = [l for l in raw_event.splitlines() if l.startswith("data:")]
                if not lines:
                    continue
                data = "\n".join(l[len("data:"):].strip() for l in lines)
                try:
                    yield json.loads(data)
                except Exception:
                    yield {"raw": data}

def fetch_pod_logs(labels, force_namespace=None, pod_name=None, tail=100):
    try:
        # Snapshot mode: open the streaming endpoint with follow=False and aggregate
        pods = {}
        for event in stream_pod_logs(
            labels=labels, force_namespace=force_namespace, tail=tail, follow=False
        ):
            pod, line, node = _extract_log_line(event)
            if line is None:
                continue
            if pod_name is not None and pod_name != pod:
                continue
            pods.setdefault(pod, {"logs": "", "describe": {}})
            pods[pod]["logs"] += (line + ("" if line.endswith("\n") else "\n"))
            if node:
                pods[pod]["describe"] = {"spec": {"node_name": node}}
        return pods
    except Exception as e:
        return {"error": str(e)}
    

def load_gpu_models(node_names=None, node_labels=None):
    data = request_to_server(
        force_url=FORCE_WATCHER_API_URL,
        force_key=FORCE_WATCHER_API_KEY_URL,
        method="post",
        endpoint="/v1/get_node_gpus",
        data={
            "node_names": node_names,
            "node_labels": node_labels
        },
        server_creds=USER_LOCAL_SERVER_FILE,
        user_cookie=USER_COOKIE
    )
    return data.items()

def get_gpu_metrics():
    data = request_to_server(
        force_url=FORCE_WATCHER_API_URL,
        force_key=FORCE_WATCHER_API_KEY_URL,
        method="get",
        endpoint="/v1/get_gpu_metrics",
        server_creds=USER_LOCAL_SERVER_FILE,
        user_cookie=USER_COOKIE
    )
    return data

def fetch_gpus(
    available=False,
    node_names=None,
    node_labels=None
):
    try:
        data = load_gpu_models(node_names=node_names, node_labels=node_labels)
        all_gpus = []
        for node, gpus in data:
            models, memories, statuses = [], [], []
            for gpu in gpus["gpus"]:
                status = gpu["ready"] if "ready" in gpu else True
                if available and not status:
                    continue
                models.append(gpu['model'])
                memories.append(gpu['memory'])
                statuses.append(str(status))
            for model, memory, status in zip(models, memories, statuses):
                #rows.append([node, "\n".join(statuses), "\n".join(models), str(gpus["available"]), str(gpus["capacity"])])
                all_gpus.append(
                    GPU(
                        node=node,
                        ready=status,
                        model=model,
                        memory=memory,
                        available=gpus["available"],
                        total=gpus["capacity"]
                    )
                )
        return all_gpus

    except Exception as e:
        return {"error": str(e)}
    
def authenticate_user(user_key=None):
    if user_key is None:
        KALAVAI_AUTH.save_auth(user_key)
    
    return KALAVAI_AUTH.load_user_session()

def load_user_session():
    return KALAVAI_AUTH.load_user_session()

def user_logout():
    return KALAVAI_AUTH.clear_auth()

def check_token(token, public=False):
    try:
        data = decode_dict(token)
        for field in MANDATORY_TOKEN_FIELDS:
            assert field in data
        if public:
            if data[PUBLIC_LOCATION_KEY] is None:
                raise ValueError("Token is not valid for public pools. Did you start the cluster with a public_location?")
        return {"status": True, "data": data}
    except Exception as e:
        return {"error": str(e)}
    
def delete_nodes(nodes):
    data = {
        "node_names": nodes
    }
    try:
        result = request_to_server(
            force_url=FORCE_WATCHER_API_URL,
            force_key=FORCE_WATCHER_API_KEY_URL,
            method="post",
            endpoint="/v1/delete_nodes",
            data=data,
            server_creds=USER_LOCAL_SERVER_FILE,
            user_cookie=USER_COOKIE
        )
        if result is None or result is True:
            return {"success": nodes}
        else:
            return {"error": result}
    except Exception as e:
        return {"error": f"Error when removing nodes {nodes}: {str(e)}"}

def cordon_nodes(nodes):
    return set_schedulable(schedulable=False, node_names=nodes)

def uncordon_nodes(nodes):
    return set_schedulable(schedulable=True, node_names=nodes)

def attach_to_pool(token, node_name=None):
    if node_name is None:
        node_name = socket.gethostname()
    
    # check token
    valid = check_token(token=token)
    if "error" in valid:
        return {"error": f"Invalid token: {valid}"}

    try:
        data = decode_dict(token)
        kalavai_seed_ip = data[CLUSTER_IP_KEY]
        cluster_name = data[CLUSTER_NAME_KEY]
        auth_key = data[AUTH_KEY]
        watcher_service = data[WATCHER_SERVICE_KEY]
        public_location = data[PUBLIC_LOCATION_KEY]
    except Exception as e:
        return {"error": f"Invalid token. {str(e)}"} 
    
    # local agent join
    # 1. Generate local cache files
    # Generate compose recipe
    generate_compose_config(
        role="",
        vpn_token=public_location,
        node_name=node_name)
    
    store_server_info(
        server_ip=kalavai_seed_ip,
        auth_key=auth_key,
        file=USER_LOCAL_SERVER_FILE,
        watcher_service=watcher_service,
        node_name=node_name,
        cluster_name=cluster_name,
        public_location=public_location,
        user_api_key=None)
    
    run_cmd(f"{CONTAINER_CMD} compose -f {USER_COMPOSE_FILE} up -d")
    # ensure we are connected
    while True:
        time.sleep(30)
        if is_watcher_alive(server_creds=USER_LOCAL_SERVER_FILE, user_cookie=USER_COOKIE):
            break

    return cluster_name

def generate_worker_package(
        target_platform="amd64",
        num_gpus=0,
        node_name=None,
        ip_address="0.0.0.0",
        storage_compatible=True,
        mode=TokenType.WORKER
):
    # get pool data from token  
    token = get_pool_token(mode=mode)
    if "error" in token:
        return {"error": f"[red]Error when getting pool token: {token['error']}"}
    
    if node_name is None:
        node_name = f"worker-{uuid.uuid4().hex[:6]}"
    
    # parse pool data
    try:
        data = decode_dict(token["token"])
        kalavai_seed_ip = data[CLUSTER_IP_KEY]
        kalavai_token = data[CLUSTER_TOKEN_KEY]
        public_location = data[PUBLIC_LOCATION_KEY]
    except Exception as e:
        return {"error": f"Invalid token. {str(e)}"} 
    
    # join private network if provided
    node_labels = {
        STORAGE_CLASS_LABEL: "enabled" if storage_compatible else "disabled",
        NODE_ROLE_LABEL: "worker"
    }
    # Generate compose recipe
    compose = generate_compose_config(
        target_platform=target_platform,
        write_to_file=False,
        role="agent",
        node_ip_address=ip_address,
        pool_ip=f"https://{kalavai_seed_ip}:6443",
        pool_token=kalavai_token,
        num_gpus=num_gpus,
        vpn_token=public_location,
        node_name=node_name,
        node_labels=node_labels)
    
    return compose


def join_pool(
        token,
        num_gpus=None,
        node_name=None,
        ip_address=None,
        target_platform="amd64",
        kalavai_api_version=None,
        mtu="",
        node_labels={},
        is_seed=False
):
    compatibility = check_worker_compatibility()
    if len(compatibility["issues"]) > 0:
        return {"error": compatibility["issues"]}

    if num_gpus is None:
        num_gpus = get_max_gpus()

    if node_name is None:
        node_name = socket.gethostname()
    
    # check token
    valid = check_token(token=token)
    if "error" in valid:
        return {"error": f"Invalid token: {valid}"}

    try:
        data = decode_dict(token)
        kalavai_seed_ip = data[CLUSTER_IP_KEY]
        kalavai_token = data[CLUSTER_TOKEN_KEY]
        cluster_name = data[CLUSTER_NAME_KEY]
        auth_key = data[AUTH_KEY]
        watcher_service = data[WATCHER_SERVICE_KEY]
        public_location = data[PUBLIC_LOCATION_KEY]
        kalavai_api_port = 49152
    except Exception as e:
        return {"error": f"Invalid token. {str(e)}"} 
    
    # join private network if provided
    node_labels = {
        **node_labels,
        STORAGE_CLASS_LABEL: "enabled" if is_storage_compatible() else "disabled",
        NODE_ROLE_LABEL: "worker" if not is_seed else "server"
    }  
    # local agent join
    # Generate compose recipe
    generate_compose_config(
        target_platform=target_platform,
        role="agent" if not is_seed else "seed",
        node_ip_address=ip_address,
        pool_ip=f"https://{kalavai_seed_ip}:6443",
        pool_token=kalavai_token,
        num_gpus=num_gpus,
        vpn_token=public_location,
        mtu=mtu,
        node_name=node_name,
        node_labels=node_labels,
        watcher_api_url=watcher_service,
        watcher_api_key=auth_key,
        kalavai_api_key=auth_key,
        kalavai_api_port=kalavai_api_port,
        kalavai_api_version=kalavai_api_version)
    
    store_server_info(
        server_ip=kalavai_seed_ip,
        auth_key=auth_key,
        file=USER_LOCAL_SERVER_FILE,
        watcher_service=watcher_service,
        node_name=node_name,
        cluster_name=cluster_name,
        public_location=public_location,
        user_api_key=None,
        kalavai_api_url=f"http://{kalavai_seed_ip}:{kalavai_api_port}",
        kalavai_api_key=auth_key)
    
    try:
        CLUSTER.start_worker_node()
    except Exception as e:
        return {"error": f"Error connecting to {cluster_name} @ {kalavai_seed_ip}. Check with the admin if the token is still valid. Error trace: {str(e)}"}

    # ensure we are connected
    while True:
        time.sleep(30)
        if is_watcher_alive(server_creds=USER_LOCAL_SERVER_FILE, user_cookie=USER_COOKIE):
            break
    
    # check the node has connected successfully
    try:
        while not CLUSTER.is_agent_running():
            time.sleep(30)
    except KeyboardInterrupt:
        return {"error": "Installation aborted. Leaving pool."}
    
    result = init_user_workspace(
        user_id=load_user_id(),
        node_name=node_name)
    if "error" in result:
        return {"error": f"Error when creating user workspace: {result}"}
    
    return cluster_name

def create_pool(
    cluster_name: str=None,
    ip_address: str=None,
    lb_ip_address: str=None,
    location: str=None,
    target_platform: str="amd64",
    watcher_image_tag: str=None,
    pool_config_file: str=None,
    kalavai_api_version: str=None,
    num_gpus: int=-1,
    node_name: str=None,
    mtu: str="",
    apps: list=[],
    node_labels: dict={}
):

    if not check_seed_compatibility():
        return {"error": "Requirements failed"}
    
    if pool_config_file is None:
        pool_config_file = DEFAULT_POOL_CONFIG_TEMPLATE

    if node_name is None:
        node_name = socket.gethostname()

    user_id = load_user_id()
    
    node_labels = {
        **node_labels,
        STORAGE_CLASS_LABEL: "enabled" if is_storage_compatible() else "disabled",
        NODE_ROLE_LABEL: "server"
    }
        
    if num_gpus < 0:
        num_gpus = get_max_gpus()

    # load values from pool config
    with open(pool_config_file, "r") as f:
        config_values = yaml.safe_load(f)
    # use default values if not provided
    try:
        watcher_image_tag = config_values["server"]["watcher_image_tag"] if watcher_image_tag is None else watcher_image_tag
        cluster_name = config_values["server"]["name"] if cluster_name is None else cluster_name
        ip_address = config_values["server"]["ip_address"] if ip_address is None else ip_address
        location = config_values["server"]["location"] if location is None else location
        target_platform = config_values["server"]["platform"] if target_platform is None else target_platform
        mtu = config_values["server"]["mtu"] if mtu == "" or mtu is None else mtu
        app_values = config_values["core"]
        kalavai_api_version = app_values["kalavai_api_version"] if kalavai_api_version is None else kalavai_api_version
        post_config_values = config_values["pool"]
        deploy_apps = {
            f"deploy_{app}": True for app in config_values["core"]["deploy"]
        }
        for app in apps:
            deploy_apps[f"deploy_{app}"] = True
    except Exception as e:
        return {"error": f"Error when loading pool config. Missing format? {str(e)}"}

    # Generate compose recipe
    # TODO: chicken and egg problem with watcher URL?
        # it's required by the worker composer file,
        # but we only know the IP after having joined the VPN?
        # Solution: I don't think we need to pass the watcher URL to the worker composer file
    auth_key = user_id if user_id is not None else str(uuid.uuid4())
    write_auth_key = str(uuid.uuid4())
    readonly_auth_key = str(uuid.uuid4())

    if ip_address is None:
        ip_address = "0.0.0.0"
    kalavai_api_port = 49152

    generate_compose_config(
        target_platform=target_platform,
        role="server",
        vpn_token=location,
        node_ip_address=ip_address,
        lb_ip_address=lb_ip_address,
        num_gpus=num_gpus,
        node_name=node_name,
        node_labels=node_labels,
        mtu=mtu,
        host_root_path=config_values["server"]["host_root_path"],
        watcher_api_key=auth_key,
        watcher_api_url=f"{ip_address}:{DEFAULT_WATCHER_PORT}",
        kalavai_api_port=kalavai_api_port,
        kalavai_api_key=auth_key,
        kalavai_api_version=kalavai_api_version,
        clickhouse_password=app_values.get("clickhouse", {}).get("password", None),
        clickhouse_endpoint=app_values.get("clickhouse", {}).get("endpoint", None),
        clickhouse_port=app_values.get("clickhouse", {}).get("port", None),
        clickhouse_username=app_values.get("clickhouse", {}).get("username", None)
    )

    # start server
    CLUSTER.start_seed_node()
    while not CLUSTER.is_agent_running():
        print("[INFO]: waiting for seed to be ready...")
        time.sleep(10)

    # select IP address (for external discovery) if usng VPN
    if location is not None and lb_ip_address is None:
        # load VPN ip
        ip_address = None
        while ip_address is None or len(ip_address) == 0:
            ip_address = CLUSTER.get_vpn_ip()
            print("[INFO]: waiting for VPN IP...")
            time.sleep(10)
    
    primary_address = ip_address if lb_ip_address is None else lb_ip_address
    # now that the primary address is known, we can generate the watcher service
    watcher_service = f"{primary_address}:{DEFAULT_WATCHER_PORT}"
    
    # populate local cred files
    values = {
        #CLUSTER_NAME_KEY: cluster_name,
        CLUSTER_IP_KEY: primary_address,
        USER_ID_KEY: user_id if user_id is not None else "",
        AUTH_KEY: auth_key,
        READONLY_AUTH_KEY: readonly_auth_key,
        WRITE_AUTH_KEY: write_auth_key,
        WATCHER_PORT_KEY: DEFAULT_WATCHER_PORT,
        WATCHER_SERVICE_KEY: watcher_service,
        USER_NODE_LABEL_KEY: USER_NODE_LABEL,
        WATCHER_IMAGE_TAG_KEY: watcher_image_tag,
    }

    store_server_info(
        server_ip=primary_address,
        auth_key=auth_key,
        readonly_auth_key=readonly_auth_key,
        write_auth_key=write_auth_key,
        file=USER_LOCAL_SERVER_FILE,
        watcher_service=watcher_service,
        node_name=node_name,
        cluster_name=cluster_name,
        public_location=location,
        user_api_key=None,
        kalavai_api_url=f"http://{ip_address}:{kalavai_api_port}",
        kalavai_api_key=auth_key,
        cluster_token=CLUSTER.get_cluster_token())
    
    # Generate helmfile recipe
    helm_yaml = load_template(
        template_path=HELM_APPS_FILE,
        values={**values, **deploy_apps, **app_values},
        #default_values_path=app_values,
        force_defaults=True)
    with open(USER_HELM_APPS_FILE, "w") as f:
        f.write(helm_yaml)
    
    # set template values in helmfile
    try:
        CLUSTER.update_dependencies(
            dependencies_file=USER_HELM_APPS_FILE
        )
    except Exception as e:
        return {"error": f"Error when updating dependencies: {str(e)}"}
    
    # wait until the server is ready to create objects
    while True:
        time.sleep(30)
        if is_watcher_alive(server_creds=USER_LOCAL_SERVER_FILE, user_cookie=USER_COOKIE):
            break

    result = pool_init(config_values=post_config_values)
    if "error" in result or ("failed" in result and len(result['failed']) > 0):
        return {"error": f"Error when initialising pool: {result}"}
    # init default namespace
    init_user_workspace(
        user_id=user_id,
        node_name=node_name,
        force_namespace="default")

    if "error" in result:
        return {"warning": result["error"]}
    if "warning" in result:
        return {"warning": result["warning"]}
    
    return {"success"}

def update_pool(debug=True, releases=None):
    try:
        CLUSTER.validate_cluster()
    except Exception as e:
        return {"error": f"Problems with your pool: {str(e)}"}
    
    if not CLUSTER.is_seed_node():
        return {"error": "You can only update a pool from the seed node."}
    
    # update dependencies
    try:
        CLUSTER.update_dependencies(debug=debug, releases=releases)
        return {"success": "Pool updating. Expect some downtime on core services"}
    except Exception as e:
        return {"error": f"[red]Error when updating pool: {str(e)}"}

def get_pool_credentials():
    return {
        KALAVAI_API_URL_KEY: load_server_info(data_key=KALAVAI_API_URL_KEY, file=USER_LOCAL_SERVER_FILE),
        KALAVAI_API_KEY_KEY: load_server_info(data_key=KALAVAI_API_KEY_KEY, file=USER_LOCAL_SERVER_FILE)
    }

def get_pool_token(mode: TokenType):

    try:
        match mode:
            case TokenType.ADMIN:
                auth_key = load_server_info(data_key=AUTH_KEY, file=USER_LOCAL_SERVER_FILE)
            case TokenType.USER:
                auth_key = load_server_info(data_key=WRITE_AUTH_KEY, file=USER_LOCAL_SERVER_FILE)
            case _:
                auth_key = load_server_info(data_key=READONLY_AUTH_KEY, file=USER_LOCAL_SERVER_FILE)
        if auth_key is None:
            return {"error": "Cannot generate selected token mode. Are you the seed node?"}

        watcher_service = load_server_info(data_key=WATCHER_SERVICE_KEY, file=USER_LOCAL_SERVER_FILE)
        public_location = load_server_info(data_key=PUBLIC_LOCATION_KEY, file=USER_LOCAL_SERVER_FILE)

        cluster_token = load_server_info(data_key=CLUSTER_TOKEN_KEY, file=USER_LOCAL_SERVER_FILE) #CLUSTER.get_cluster_token()

        ip_address = load_server_info(SERVER_IP_KEY, file=USER_LOCAL_SERVER_FILE)
        cluster_name = load_server_info(data_key=CLUSTER_NAME_KEY, file=USER_LOCAL_SERVER_FILE)

        join_token = generate_join_token(
            cluster_ip=ip_address,
            cluster_name=cluster_name,
            cluster_token=cluster_token,
            auth_key=auth_key,
            watcher_service=watcher_service,
            public_location=public_location
        )

        return {"token": join_token}
    except Exception as e:
        return {"error": f"Error when generating token: {str(e)}"}

def pool_init(config_values=None):
    """Deploy configured objects to initialise pool"""
    if config_values is None:
        return
    
    # load template config and populate with values
    sidecar_template_yaml = load_template(
        template_path=POOL_CONFIG_TEMPLATE,
        values=config_values)

    try:
        result = request_to_server(
            force_url=FORCE_WATCHER_API_URL,
            force_key=FORCE_WATCHER_API_KEY_URL,
            method="post",
            endpoint="/v1/deploy_generic_model",
            data={"config": sidecar_template_yaml},
            server_creds=USER_LOCAL_SERVER_FILE,
            user_cookie=USER_COOKIE
        )
        return result
    except Exception as e:
        return {"error": f"[red]Error when connecting to kalavai service: {str(e)}"}

def is_connected():
    return is_watcher_alive(server_creds=USER_LOCAL_SERVER_FILE, user_cookie=USER_COOKIE, timeout=10)

def is_agent_running():
    return CLUSTER.is_agent_running()

def is_server():
    return CLUSTER.is_seed_node()

def pause_agent(retries=3):
    try:
        while retries > 0:
            state = CLUSTER.pause_agent()
            if state:
                return {"success"}
            time.sleep(5)
            retries -= 1
    except:
        return {"error": "Could not pause agent"}

def resume_agent(retries=3):
    try:
        while retries > 0:
            state = CLUSTER.restart_agent()
            if state:
                return {"success"}
            time.sleep(5)
            retries -= 1
    except:
        return {"error": "Could not resume agent"}

def cleanup_local():
    safe_remove(CONTAINER_HOST_PATH)
    safe_remove(USER_COMPOSE_FILE)
    safe_remove(USER_VPN_COMPOSE_FILE)
    safe_remove(USER_HELM_APPS_FILE)
    safe_remove(USER_KUBECONFIG_FILE)
    safe_remove(USER_LOCAL_SERVER_FILE)
    safe_remove(USER_TEMPLATES_FOLDER)

def delete_node(name):
    data = {
        "node_names": [name]
    }
    try:
        result = request_to_server(
            force_url=FORCE_WATCHER_API_URL,
            force_key=FORCE_WATCHER_API_KEY_URL,
            method="post",
            endpoint="/v1/delete_nodes",
            data=data,
            server_creds=USER_LOCAL_SERVER_FILE,
            user_cookie=USER_COOKIE
        )
        if result is None or result is True:
            return {f"Node {name} deleted successfully"}
        else:
            return {"error": result}
    except Exception as e:
        return {"error": str(e)}

def stop_pool(skip_node_deletion=False):
    # delete local node from server
    logs = []
    if not skip_node_deletion:
        logs.append(
            delete_node(load_server_info(data_key=NODE_NAME_KEY, file=USER_LOCAL_SERVER_FILE))
        )
    
    # disconnect from VPN first, then remove agent, then remove local files
    try:
        vpns = leave_vpn(container_name=DEFAULT_VPN_CONTAINER_NAME)
        if vpns is not None:
            for vpn in vpns:
                logs.append(f"You have left {vpn} VPN")
    except:
        # no vpn
        pass

    # remove local node agent
    CLUSTER.remove_agent()

    # clean local files
    cleanup_local()

    return {"logs": logs}

def add_node_labels(node_name: str, labels: dict):
    """
    Add labels to a node in the cluster.
    
    Args:
        node_name (str): Name of the node to label
        labels (dict): Dictionary of labels to add to the node
        
    Returns:
        dict: Result of the operation with either success or error message
    """
    data = {
        "node_name": node_name,
        "labels": {f"{NODE_LABEL_PREFIX}{k}": v for k, v in labels.items()}
    }
    try:
        result = request_to_server(
            force_url=FORCE_WATCHER_API_URL,
            force_key=FORCE_WATCHER_API_KEY_URL,
            method="post",
            endpoint="/v1/add_labels_to_node",
            data=data,
            server_creds=USER_LOCAL_SERVER_FILE,
            user_cookie=USER_COOKIE
        )
        if "error" in result:
            return {"error": result["error"]}
        else:
            return {"success": result}

    except Exception as e:
        return {"error": f"Error when adding labels to node {node_name}: {str(e)}"}

def get_node_labels(node_names: list[str] = None):
    """
    Get labels for specified nodes in the cluster.
    
    Args:
        node_names (list[str]): List of node names to fetch labels from
        
    Returns:
        dict: Result containing the labels for each node or error message
    """
    data = {
        "node_names": node_names
    }
    try:
        result = request_to_server(
            force_url=FORCE_WATCHER_API_URL,
            force_key=FORCE_WATCHER_API_KEY_URL,
            method="post",
            endpoint="/v1/get_node_labels",
            data=data,
            server_creds=USER_LOCAL_SERVER_FILE,
            user_cookie=USER_COOKIE
        )
        if result is not None:
            return {"labels": {node: {k: v for k, v in labels.items() if k.startswith(NODE_LABEL_PREFIX)} for node, labels in result.items()}}
        else:
            return {"error": "Failed to fetch node labels"}
    except Exception as e:
        return {"error": f"Error when fetching node labels: {str(e)}"}


if __name__ == "__main__":
    print(get_gpu_metrics())