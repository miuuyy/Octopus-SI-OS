import CoreGraphics
import Foundation
import ImageIO
import Network

final class PhoneStreamService: ObservableObject, @unchecked Sendable {
    @Published private(set) var isRunning = false
    @Published private(set) var statusMessage = "Phone stream idle"
    @Published private(set) var errorMessage: String?
    @Published private(set) var frameCount = 0
    @Published private(set) var videoAspectRatio: Double = 4.0 / 3.0
    @Published private(set) var lastFrame: CGImage?

    var frameHandler: ((CGImage) -> Void)?

    private let queue = DispatchQueue(label: "airhand.phone.stream", qos: .userInteractive)
    private let port: NWEndpoint.Port = 47831
    private var listener: NWListener?
    private var connection: NWConnection?
    private var deliveredFrameCount = 0

    var endpointDescription: String {
        "\(Host.current().localizedName ?? "Mac").local:\(port.rawValue)"
    }

    func start() {
        queue.async { [weak self] in
            guard let self else { return }
            self.teardownLocked()

            do {
                let parameters = NWParameters.tcp
                parameters.allowLocalEndpointReuse = true
                let listener = try NWListener(using: parameters, on: self.port)
                listener.service = NWListener.Service(name: "AirHand", type: "_airhand._tcp")
                listener.newConnectionHandler = { [weak self, weak listener] connection in
                    guard let self, let listener, self.listener === listener else {
                        connection.cancel()
                        return
                    }
                    self.accept(connection)
                }
                listener.stateUpdateHandler = { [weak self, weak listener] state in
                    guard let self, let listener, self.listener === listener else { return }
                    self.handle(state: state, for: listener)
                }
                self.listener = listener
                self.deliveredFrameCount = 0
                let endpoint = self.endpointDescription
                DispatchQueue.main.async {
                    self.isRunning = true
                    self.errorMessage = nil
                    self.frameCount = 0
                    self.lastFrame = nil
                    self.statusMessage = "Waiting for AirHand Phone on \(endpoint)"
                }
                listener.start(queue: self.queue)
            } catch {
                DispatchQueue.main.async {
                    self.isRunning = false
                    self.errorMessage = error.localizedDescription
                    self.statusMessage = "Phone stream failed: \(error.localizedDescription)"
                }
            }
        }
    }

    func stop() {
        queue.async { [weak self] in
            guard let self else { return }
            self.teardownLocked()
            DispatchQueue.main.async {
                self.isRunning = false
                self.statusMessage = "Phone stream stopped"
            }
        }
    }

    private func teardownLocked() {
        let oldConnection = connection
        let oldListener = listener
        connection = nil
        listener = nil
        oldConnection?.stateUpdateHandler = nil
        oldConnection?.cancel()
        oldListener?.newConnectionHandler = nil
        oldListener?.stateUpdateHandler = nil
        oldListener?.cancel()
    }

    private func accept(_ nextConnection: NWConnection) {
        let previousConnection = connection
        connection = nextConnection
        previousConnection?.stateUpdateHandler = nil
        previousConnection?.cancel()
        nextConnection.stateUpdateHandler = { [weak self, weak nextConnection] state in
            guard let self, let nextConnection, self.connection === nextConnection else { return }
            self.handle(connectionState: state, for: nextConnection)
        }
        nextConnection.start(queue: queue)
        receiveLength(from: nextConnection)
    }

    private func receiveLength(from connection: NWConnection) {
        connection.receive(minimumIncompleteLength: 4, maximumLength: 4) { [weak self, weak connection] data, _, isComplete, error in
            guard let self, let connection, self.connection === connection else { return }
            if let error {
                self.failConnection("Phone stream read failed: \(error.localizedDescription)", for: connection)
                return
            }
            guard !isComplete, let data, data.count == 4 else {
                self.failConnection("Phone disconnected", for: connection)
                return
            }

            let length = data.reduce(UInt32(0)) { ($0 << 8) | UInt32($1) }
            guard length > 0, length <= 8_000_000 else {
                self.failConnection("Invalid phone frame size: \(length)", for: connection)
                return
            }
            self.receiveFrame(length: Int(length), from: connection)
        }
    }

    private func receiveFrame(length: Int, from connection: NWConnection) {
        connection.receive(minimumIncompleteLength: length, maximumLength: length) { [weak self, weak connection] data, _, isComplete, error in
            guard let self, let connection, self.connection === connection else { return }
            if let error {
                self.failConnection("Phone frame failed: \(error.localizedDescription)", for: connection)
                return
            }
            guard !isComplete, let data, data.count == length else {
                self.failConnection("Phone disconnected", for: connection)
                return
            }

            if let image = Self.decodeImage(data) {
                self.publish(image)
            }
            self.receiveLength(from: connection)
        }
    }

    private func publish(_ image: CGImage) {
        deliveredFrameCount += 1
        let nextFrameCount = deliveredFrameCount
        let aspectRatio = Double(image.width) / Double(max(image.height, 1))
        DispatchQueue.main.async {
            self.frameCount = nextFrameCount
            self.videoAspectRatio = aspectRatio
            self.lastFrame = image
            self.statusMessage = "Phone stream running: \(image.width)x\(image.height), frames \(nextFrameCount)"
        }
        frameHandler?(image)
    }

    private func handle(state: NWListener.State, for listener: NWListener) {
        guard self.listener === listener else { return }
        switch state {
        case .ready:
            let endpoint = endpointDescription
            DispatchQueue.main.async {
                self.isRunning = true
                self.errorMessage = nil
                self.statusMessage = "Waiting for AirHand Phone on \(endpoint)"
            }
        case .failed(let error):
            self.listener = nil
            listener.cancel()
            DispatchQueue.main.async {
                self.isRunning = false
                self.errorMessage = error.localizedDescription
                self.statusMessage = "Phone listener failed: \(error.localizedDescription)"
            }
        case .cancelled:
            self.listener = nil
            DispatchQueue.main.async {
                self.isRunning = false
                self.statusMessage = "Phone stream stopped"
            }
        default:
            break
        }
    }

    private func handle(connectionState state: NWConnection.State, for connection: NWConnection) {
        guard self.connection === connection else { return }
        switch state {
        case .ready:
            DispatchQueue.main.async {
                self.errorMessage = nil
                self.statusMessage = "Phone connected"
            }
        case .failed(let error):
            failConnection("Phone connection failed: \(error.localizedDescription)", for: connection)
        case .cancelled:
            failConnection("Phone disconnected", for: connection)
        default:
            break
        }
    }

    private func failConnection(_ message: String, for failedConnection: NWConnection) {
        guard self.connection === failedConnection else { return }
        self.connection = nil
        failedConnection.stateUpdateHandler = nil
        failedConnection.cancel()
        DispatchQueue.main.async {
            self.errorMessage = message
            self.statusMessage = message
        }
    }

    private static func decodeImage(_ data: Data) -> CGImage? {
        guard let source = CGImageSourceCreateWithData(data as CFData, nil) else {
            return nil
        }
        return CGImageSourceCreateImageAtIndex(source, 0, nil)
    }
}
