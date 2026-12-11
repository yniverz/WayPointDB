[![License: NCPUL](https://img.shields.io/badge/license-NCPUL-blue.svg)](./LICENSE.md)

# WayPointDB

## Overview
WayPointDB is a lightweight GPS data collection API, just like Google's Timeline feature, that interacts with a PostgreSQL database and is deployed using Docker and Nginx. 
WayPointDB is focused on fast and efficient data collection and retrieval, so the user wont have to wait around for the webpage to load or the data to be processed, and can easily sift through their data using the Stats and Map pages.

## Key Benefits
- Multi-User support
- Multi-Trace per User support
- REST API for GPS data collection
- Pure Flask-Jinja-based interface
    - Server side rendering for fast page loads
- Dockerized deployment

<i>Map page</i>
![Screenshot of the Map page](https://github.com/user-attachments/assets/ed178066-c75d-4471-b9c5-b675c6dd33a8)

<i>Stats page</i>
![Screenshot of the Stats page](https://github.com/user-attachments/assets/c11e8beb-a8e8-4a07-bb2a-c95e5020b047)

<i>Import page</i>
![Screenshot of the Import page](https://github.com/user-attachments/assets/37782b04-b6fe-4f08-a516-d3303f25b22b)

<i>Lifetime Heatmap</i>
![Screenshot of the Lifetime Heatmap](https://github.com/user-attachments/assets/4feba90f-c3ed-474f-979d-87a819b694b7)


## Prerequisites
To run this project, you could use the following tools:
- [Docker](https://www.docker.com/)
- [Docker Compose](https://docs.docker.com/compose/install/) v2.24 or newer

## Installation
To install the project, clone the repository, change directory to the project folder, build the Docker image, and run the Docker container (```-d``` for detached mode)
```bash
git clone https://github.com/yniverz/WayPointDB
cd WayPointDB
docker compose build
docker compose up -d
```

### Portainer
The repo can also be deployed as a Portainer stack from Git: Stacks → Add stack → Repository, URL `https://github.com/yniverz/WayPointDB`, reference `refs/heads/main` (or a release tag such as `refs/tags/v0.3.4`), compose path `docker-compose.yml`. Set your settings (`POSTGRES_PASSWORD`, `PHOTON_SERVER_*`, `TZ`, ...) as the stack's environment variables; Portainer stores them in `stack.env`, which overrides the defaults from `.env`. To update, use "Pull and redeploy" (with re-build) or enable Portainer's automatic updates.

## Configuration
The project can be configured by modifying variables in the ```docker-compose.yml``` file. The following variables are commonly modified:
- <strong>```.env```: ```PHOTON_SERVER_*```</strong>
The host, HTTPS status, and an optional API key of the Photon server (see [Photon Server](#photon-server))
- <strong>nginx: ports: ```80:80```</strong>
The first port is the port at which WayPointDB is accessible, and can be customized to an available port on the host machine.

## Usage

### First Steps
The project can be accessed by navigating to the IP address of the host machine on the specified port. Log in with the default credentials: ```admin@example.com``` and ```password```. The E-Mail and password can be changed in the ```Account``` page and is strongly recommended.

### Data Collection
There are currently two ways to collect GPS data using a mobile device:
- Using the [Overland](https://overland.p3k.app) app, which can be configured to send data to WayPointDB using the ```/api/v1/gps/overland?api_key=<KEY>``` API endpoint.
- Using the OwnTracks app, which can be configured to send data to WayPointDB using the ```/api/v1/gps/owntracks?api_key=<KEY>``` API endpoint
- **Apple AirTags** are also finally supported using the [WayPointDB AirTag Integration](https://github.com/yniverz/WayPointDB-AirTag-Integration)

**Note:** I recommend using the Overland app, as it is easy to setup and does not require an account.

#### Replay
The ```Replay``` page plays back a trace like a film: drag, scroll or play a clock-time tape that runs endlessly through all of its data, with the speed drawn as a graph and long stretches without data shaded (and skipped while playing). The map follows the position at that moment and shows the current speed; when photos are within a week, the picture taken at that moment is shown next to it. It replaces the former speed map; links from the map's point popup open it at that point.

The magnifier (```M``` or the lens button) shows a box drawn on the picture enlarged next to it and follows it from photo to photo as you scrub or play, at whatever size it appears. It stops the tape at the first photo where it cannot find the box with confidence, so a wrong box never carries on; you can place the box there by hand and keep going. The range where the box was followed is highlighted on the tape and on the map's track. **Enhance** (```E```) lines up the followed photos to a fraction of a pixel and merges them into one picture enlarged 2–3× (multi-frame super-resolution), next to the sharpest single photo for comparison; photos that do not line up are left out, motion-blurred ones count with their blur, and the result can be downloaded. Before showing it, it checks that the merge predicts a photo it was not given better than the sharpest photo alone; if not, it shows that photo instead and says so. On the tape, scrolling sideways moves through time and scrolling up or down zooms.

#### Photos
Clients such as a car camera can send pictures to ```/api/v1/photos/upload?api_key=<KEY>&timestamp=<seconds since epoch>``` (optional ```&source=<label>```), with the JPEG, PNG or WebP image as the request body or as the multipart field ```image``` (up to 10 MB, set with ```PHOTO_MAX_BYTES```). Photos are stored by time only and matched to the track by that time: the map shows the photo taken within a minute of a point in its popup, and the ```Photos``` page lists them by day. Clicking a photo opens it on the ```Replay``` page. The GPS endpoints are unchanged. Photos are kept in the ```photos``` Docker volume.

#### Alternative Endpoints
- ```/api/v1/gps/overland``` can also be reached using ```/api/v1/overland/batches```
- ```/api/v1/gps/owntracks``` can also be reached using ```/api/v1/owntracks/points```

### Imports
GPS data can be imported from a json file using the ```Import``` page, accessible from the ```Account``` page. The json file should be in a specific format, and an example can be found on the import page.

#### Common Formats
You can import GPS data from various sources, such as **Google Timeline**, **GPX** and **GeoJson** files. In order to do so, you need to transform the data to the required format. WayPointDB provides a transformation tool that can be accessed by visiting the ```/static/transform``` page and selecting the appropriate format.
First select an available format, then select the file to be transformed. After downloading the transformed file, you can import it using the ```Import``` page.

### API
An API key for each user can be generated in the respective ```Account``` page, and is required for API requests.

WayPointDB has a Swagger API documentation page that can be accessed by navigating to ```/api/v1/docs```.

### Users
Users can be added, edited, and deleted in the ```Manage Users``` page. Only ```admin``` users can view this page.

### Additional Traces
Users can add additional traces to their account in the ```Manage Traces``` page accessible from the ```Account``` page. These traces are like profiles for each account and can be selected in the menu bar. Traces can be shared or transfered to other users as well.

### WayPointDB iOS App
The [WayPointDB iOS App](https://github.com/yniverz/WayPointDB-iOS) is a native iOS app that can be used to view and manage WayPointDB data. It is a work in progress and is not yet fully functional.

**Note:** This app does NOT collect any gps data. use one of the options above instead. The iOS app is not available on the App Store, but can be built from source using Xcode.

## Scheduled Jobs
Each user can schedule jobs (e.g. geocoding new points or generating statistics) on the ```Jobs``` page. Every enabled job runs once a day at the selected hour. New users start with geocoding of new points and statistics generation scheduled at 00:00.

The hour refers to the server time, which is UTC unless you set a timezone in the ```.env``` file:
```bash
TZ=Europe/Berlin
```

## Update
To get the latest release and automatically rebuild the image you can run `./update.sh`. If you for some reason want the latest unreleased verion of the project, as found in the main branch, you can use the `--unreleased` flag.


## Photon Server
WayPointDB can use a [Photon server](https://github.com/komoot/photon) for reverse geocoding. It is recommended to use a self-hosted instance of the Photon server to avoid rate limiting, and to ensure the privacy of the data. Some hosting providers use an api key for authentication, which can be set in the ```.env``` file. WayPointDB will pass this as the ```X-Api-Key``` header in the requests to the Photon server.

To use Photon, set the following environment variables in the ```.env``` file in the project root (it is loaded into the `backend` container and is not tracked by git, so your settings survive updates):
```bash
# e.g. photon.komoot.io, optionally with :port
PHOTON_SERVER_HOST=photon.domain.tld
# false if the server uses plain HTTP (default: true)
PHOTON_SERVER_HTTPS=true
# optional, only if the server requires an api key
PHOTON_SERVER_API_KEY='your-api-key'
```
Geocoding sends up to 4 requests to the Photon server in parallel. Set `PHOTON_SERVER_CONCURRENCY` to change this, e.g. to `1` for a public server with rate limits.

Wrap the API key in single quotes if it contains special characters such as `\`, `$`, `#` or spaces. After changing ```.env```, recreate the backend container with ```docker compose up -d --force-recreate backend```.

<hr>

### References
- Highly inspired by [DaWarIch](https://github.com/Freika/dawarich) but with a focus on "as fast as possible" web UI, data viewing and retrieval
- Icon made by [Freepik](https://www.flaticon.com/authors/freepik)
