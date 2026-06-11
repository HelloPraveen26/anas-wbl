import asyncio
import os
import aiohttp
from livekit.plugins.deepgram import _utils

async def main():
    api_key = os.environ.get("DEEPGRAM_API_KEY", "c18ebf2a4446d917553ee77ae65a2ca24a87fb47")
    opts = {"model": "nova-3", "translate": "en", "encoding": "linear16", "sample_rate": 16000, "channels": 1}
    url = _utils._to_deepgram_url(opts, "https://api.deepgram.com/v1/listen", websocket=True)
    print("URL:", url)
    async with aiohttp.ClientSession() as session:
        try:
            async with session.ws_connect(url, headers={"Authorization": f"Token {api_key}"}) as ws:
                print("Connected!")
                await ws.close()
        except Exception as e:
            print("Failed:", e)

asyncio.run(main())
