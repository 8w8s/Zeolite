import asyncio
import importlib.metadata
import sys

from aioquic.asyncio import QuicConnectionProtocol, serve
from aioquic.h3.connection import H3_ALPN, H3Connection
from aioquic.h3.events import HeadersReceived
from aioquic.quic.configuration import QuicConfiguration
from aioquic.quic.events import ProtocolNegotiated


class WebTransportProtocol(QuicConnectionProtocol):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, **kwargs)
        self.http = None

    def quic_event_received(self, event):
        if isinstance(event, ProtocolNegotiated):
            self.http = H3Connection(self._quic, enable_webtransport=True)
        if self.http is None:
            return
        for h3_event in self.http.handle_event(event):
            if not isinstance(h3_event, HeadersReceived):
                continue
            headers = dict(h3_event.headers)
            valid = (
                headers.get(b":method") == b"CONNECT"
                and headers.get(b":protocol") == b"webtransport"
                and headers.get(b":path") == b"/socket"
                and headers.get(b":authority") is not None
            )
            response = [(b":status", b"200" if valid else b"404")]
            if valid:
                response.append((b"sec-webtransport-http3-draft", b"draft02"))
            self.http.send_headers(
                stream_id=h3_event.stream_id,
                headers=response,
                end_stream=not valid,
            )


async def main():
    configuration = QuicConfiguration(
        alpn_protocols=H3_ALPN,
        is_client=False,
        max_datagram_frame_size=65536,
    )
    configuration.load_cert_chain(sys.argv[1], sys.argv[2])
    server = await serve(
        "127.0.0.1",
        0,
        configuration=configuration,
        create_protocol=WebTransportProtocol,
    )
    port = server._transport.get_extra_info("sockname")[1]
    print("PORT " + str(port) + " " + importlib.metadata.version("aioquic"), flush=True)
    await asyncio.Future()


asyncio.run(main())
