// fi-dictado: escucha el micrófono y transcribe en este Mac. Lo lanza el proceso
// principal de fi por cada dictado y termina con él.
//
// stdin, un JSON por línea: primero {"idioma","vocabulario"}; después
// {"orden":"terminar"}. Si stdin se cierra, sale sin decir nada más.
// stdout, un JSON por línea: escuchando, parcial, final o error (`Salida`). `raras`
// son las palabras de ese texto que no están en los diccionarios de macOS: con ellas
// main/terminos-dictado.ts sabe qué puede corregir sin dañar español legítimo.
// El audio no se guarda y nada de lo dicho va a stderr ni a registros.
//
// `--archivo <wav>` lee de un archivo, a su ritmo, en vez del micrófono: es para
// medir la calidad. fi nunca pasa argumentos.

import AVFoundation
import AppKit
import Foundation
import Speech

struct Peticion: Decodable {
  let idioma: String
  let vocabulario: [String]
}

struct Orden: Decodable {
  let orden: String
}

struct Salida: Encodable {
  var t: String
  var firme: String?
  var provisional: String?
  var texto: String?
  var raras: [String]?
  var codigo: String?

  static let candado = NSLock()

  func emitir() {
    guard var linea = try? JSONEncoder().encode(self) else { return }
    linea.append(0x0A)
    Self.candado.withLock { FileHandle.standardOutput.write(linea) }
  }
}

/// Los códigos son el contrato con `main/dictado.ts`.
struct Fallo: Error {
  let codigo: String
  static let sinSoporte = Fallo(codigo: "sin-soporte")
  static let sinIdioma = Fallo(codigo: "sin-idioma")
  static let sinModelo = Fallo(codigo: "sin-modelo")
  static let sinPermiso = Fallo(codigo: "sin-permiso")
  static let sinMicrofono = Fallo(codigo: "sin-microfono")
}

/// De dónde sale el audio. `alRecibir` puede llegar desde cualquier hilo.
protocol Fuente: AnyObject {
  func empezar(_ alRecibir: @escaping (AVAudioPCMBuffer) -> Void) throws
  /// Vuelve cuando ya no va a llegar más audio.
  func terminar() async
}

/// Quien transcribe. Otro motor (Parakeet, por ejemplo) solo tiene que cumplir esto.
protocol Motor {
  /// En lo que hay que entregarle el audio.
  var formato: AVAudioFormat { get }
  func anadir(_ audio: AVAudioPCMBuffer)
  /// Transcribe hasta `finAudio`; devuelve lo entendido.
  func transcribir(_ alAvanzar: @escaping (_ firme: String, _ provisional: String) async -> Void) async throws -> String
  func finAudio()
}

final class Microfono: Fuente {
  private let motor = AVAudioEngine()
  private var observador: NSObjectProtocol?
  /// Al soltar la tecla, la última sílaba aún viene de camino.
  private let cola: Duration = .milliseconds(200)

  func empezar(_ alRecibir: @escaping (AVAudioPCMBuffer) -> Void) throws {
    // El permiso lo pide fi, no este proceso: aquí nunca sale un diálogo.
    guard AVCaptureDevice.authorizationStatus(for: .audio) == .authorized else { throw Fallo.sinPermiso }
    try conectar(alRecibir)
    // Al poner o quitar unos auriculares el motor se detiene y cambia de formato.
    observador = NotificationCenter.default.addObserver(
      forName: .AVAudioEngineConfigurationChange, object: motor, queue: .main
    ) { [weak self] _ in
      guard let self else { return }
      self.motor.inputNode.removeTap(onBus: 0)
      do { try self.conectar(alRecibir) } catch { salirCon(Fallo.sinMicrofono) }
    }
  }

  private func conectar(_ alRecibir: @escaping (AVAudioPCMBuffer) -> Void) throws {
    let entrada = motor.inputNode
    let formato = entrada.outputFormat(forBus: 0)
    // Sin micrófono el formato viene a cero, e instalar el grifo abortaría el proceso.
    guard formato.sampleRate > 0, formato.channelCount > 0 else { throw Fallo.sinMicrofono }
    entrada.installTap(onBus: 0, bufferSize: 2048, format: formato) { audio, _ in alRecibir(audio) }
    motor.prepare()
    do { try motor.start() } catch { throw Fallo.sinMicrofono }
  }

  func terminar() async {
    try? await Task.sleep(for: cola)
    if let observador { NotificationCenter.default.removeObserver(observador) }
    motor.inputNode.removeTap(onBus: 0)
    motor.stop()
  }
}

/// Entrega un archivo al ritmo al que se habló.
final class Archivo: Fuente {
  private let archivo: AVAudioFile
  private(set) var tarea: Task<Void, Never>?

  init(_ ruta: String) throws {
    archivo = try AVAudioFile(forReading: URL(fileURLWithPath: ruta))
  }

  func empezar(_ alRecibir: @escaping (AVAudioPCMBuffer) -> Void) throws {
    let formato = archivo.processingFormat
    let trozo = AVAudioFrameCount(formato.sampleRate / 20)
    tarea = Task { [archivo] in
      while archivo.framePosition < archivo.length {
        guard let audio = AVAudioPCMBuffer(pcmFormat: formato, frameCapacity: trozo),
          (try? archivo.read(into: audio, frameCount: trozo)) != nil, audio.frameLength > 0
        else { return }
        alRecibir(audio)
        try? await Task.sleep(for: .milliseconds(50))
      }
    }
  }

  func terminar() async { await tarea?.value }
}

/// Pasa el audio al formato del motor. Se rehace si cambia el de entrada.
final class Conversor {
  private let destino: AVAudioFormat
  private var conversor: AVAudioConverter?

  init(a destino: AVAudioFormat) { self.destino = destino }

  func convertir(_ audio: AVAudioPCMBuffer) -> AVAudioPCMBuffer? {
    if conversor?.inputFormat != audio.format {
      conversor = AVAudioConverter(from: audio.format, to: destino)
      // Sin esto, cada trozo empezaría con unas muestras en silencio.
      conversor?.primeMethod = .none
    }
    let capacidad = Double(audio.frameLength) * destino.sampleRate / audio.format.sampleRate
    guard let conversor,
      let salida = AVAudioPCMBuffer(pcmFormat: destino, frameCapacity: AVAudioFrameCount(capacidad.rounded(.up)) + 16)
    else { return nil }
    var entregado = false
    let estado = conversor.convert(to: salida, error: nil) { _, pedido in
      pedido.pointee = entregado ? .noDataNow : .haveData
      defer { entregado = true }
      return entregado ? nil : audio
    }
    return estado == .error || salida.frameLength == 0 ? nil : salida
  }
}

/// Qué palabras no conoce macOS, ni en el idioma del dictado ni en inglés.
@MainActor
final class Diccionario {
  private let idiomas: [String]
  private var esRara: [String: Bool] = [:]

  init(idioma: String) { idiomas = [String(idioma.prefix(2)), "en"] }

  func raras(en texto: String) -> [String] {
    let palabras = Set(texto.split { !$0.isLetter && !$0.isNumber }.map(String.init))
    return palabras.filter { palabra in
      if let sabido = esRara[palabra] { return sabido }
      let rara = idiomas.allSatisfy { idioma in
        NSSpellChecker.shared.checkSpelling(
          of: palabra, startingAt: 0, language: idioma, wrap: false, inSpellDocumentWithTag: 0, wordCount: nil
        ).location != NSNotFound
      }
      esRara[palabra] = rara
      return rara
    }
  }
}

/// Un transcriptor de Apple con su analizador y su cola de audio.
@available(macOS 26.0, *)
final class Oyente {
  private let transcriptor: any SpeechModule
  private let analizador: SpeechAnalyzer
  private let entrada: AsyncStream<AnalyzerInput>
  let grifo: AsyncStream<AnalyzerInput>.Continuation

  init(_ transcriptor: any SpeechModule) {
    self.transcriptor = transcriptor
    analizador = SpeechAnalyzer(modules: [transcriptor])
    (entrada, grifo) = AsyncStream.makeStream()
  }

  func transcribir(
    vocabulario: [String], _ alAvanzar: @escaping (String, String) async -> Void
  ) async throws -> String {
    let contexto = AnalysisContext()
    contexto.contextualStrings[.general] = vocabulario
    try await analizador.setContext(contexto)
    let resultados = Task { [transcriptor] in
      if let transcriptor = transcriptor as? SpeechTranscriber {
        return try await Self.juntar(transcriptor.results, \.text, alAvanzar)
      }
      return try await Self.juntar((transcriptor as! DictationTranscriber).results, \.text, alAvanzar)
    }
    // `analyzeSequence` vuelve cuando se acaba el audio.
    if let ultimo = try await analizador.analyzeSequence(entrada) {
      try await analizador.finalizeAndFinish(through: ultimo)
    } else {
      await analizador.cancelAndFinishNow()
    }
    return try await resultados.value
  }

  private static func juntar<Resultados: AsyncSequence>(
    _ resultados: Resultados, _ texto: KeyPath<Resultados.Element, AttributedString>,
    _ alAvanzar: (String, String) async -> Void
  ) async throws -> String where Resultados.Element: SpeechModuleResult {
    var firme = ""
    for try await resultado in resultados {
      let nuevo = String(resultado[keyPath: texto].characters)
      if resultado.isFinal { firme += nuevo }
      await alAvanzar(firme, resultado.isFinal ? "" : nuevo)
    }
    return firme
  }
}

@available(macOS 26.0, *)
final class MotorDeApple: Motor {
  let formato: AVAudioFormat
  private let vocabulario: [String]
  private let preciso: Oyente
  /// Lo que se ve mientras se habla. Va aparte: en el mismo analizador, el preciso acierta menos.
  private let avance: Oyente?

  init(idioma: String, vocabulario: [String]) async throws {
    let transcriptores = try await Self.elegir(Locale(identifier: idioma))
    guard let formato = await SpeechAnalyzer.bestAvailableAudioFormat(compatibleWith: transcriptores)
    else { throw Fallo.sinModelo }
    self.formato = formato
    self.vocabulario = vocabulario
    preciso = Oyente(transcriptores[0])
    avance = transcriptores.count > 1 ? Oyente(transcriptores[1]) : nil
  }

  /// `SpeechTranscriber` se equivoca menos y es más rápido. Sin su modelo, el del dictado de macOS.
  /// fi no baja ninguno por su cuenta.
  private static func elegir(_ pedido: Locale) async throws -> [any SpeechModule] {
    if SpeechTranscriber.isAvailable, let local = await SpeechTranscriber.supportedLocale(equivalentTo: pedido),
      esta(local, en: await SpeechTranscriber.installedLocales)
    {
      // Sin `.fastResults` acierta más, pero no dice nada hasta el final; con él, contesta sobre la marcha.
      return [[], [.volatileResults, .fastResults]].map { opciones in
        SpeechTranscriber(locale: local, transcriptionOptions: [], reportingOptions: opciones, attributeOptions: [])
      }
    }
    guard let local = await DictationTranscriber.supportedLocale(equivalentTo: pedido) else { throw Fallo.sinIdioma }
    guard esta(local, en: await DictationTranscriber.installedLocales) else { throw Fallo.sinModelo }
    return [DictationTranscriber(locale: local, preset: .progressiveLongDictation)]
  }

  private static func esta(_ local: Locale, en instalados: [Locale]) -> Bool {
    instalados.contains { $0.identifier(.bcp47) == local.identifier(.bcp47) }
  }

  func anadir(_ audio: AVAudioPCMBuffer) {
    preciso.grifo.yield(AnalyzerInput(buffer: audio))
    avance?.grifo.yield(AnalyzerInput(buffer: audio))
  }

  func finAudio() {
    // Sin un silencio detrás, la última palabra sale a medias («tab» por «tablas»).
    let muestras = AVAudioFrameCount(formato.sampleRate * 0.3)
    if let silencio = AVAudioPCMBuffer(pcmFormat: formato, frameCapacity: muestras) {
      silencio.frameLength = muestras
      for canal in UnsafeMutableAudioBufferListPointer(silencio.mutableAudioBufferList) {
        if let datos = canal.mData { memset(datos, 0, Int(canal.mDataByteSize)) }
      }
      anadir(silencio)
    }
    preciso.grifo.finish()
    avance?.grifo.finish()
  }

  func transcribir(_ alAvanzar: @escaping (String, String) async -> Void) async throws -> String {
    guard let avance else { return try await preciso.transcribir(vocabulario: vocabulario, alAvanzar) }
    // Si el avance falla, el dictado sigue: solo deja de verse mientras se habla.
    Task { [vocabulario] in _ = try? await avance.transcribir(vocabulario: vocabulario, alAvanzar) }
    return try await preciso.transcribir(vocabulario: vocabulario) { _, _ in }
  }
}

func salirCon(_ error: Error) -> Never {
  Salida(t: "error", codigo: (error as? Fallo)?.codigo ?? "fallo").emitir()
  exit(1)
}

@main
struct FiDictado {
  static func main() async {
    guard #available(macOS 26.0, *) else { salirCon(Fallo.sinSoporte) }
    var ordenes = FileHandle.standardInput.bytes.lines.makeAsyncIterator()
    guard let linea = try? await ordenes.next(),
      let peticion = try? JSONDecoder().decode(Peticion.self, from: Data(linea.utf8))
    else { exit(2) }

    do {
      let argumentos = CommandLine.arguments
      let deArchivo = argumentos.count == 3 && argumentos[1] == "--archivo" ? try Archivo(argumentos[2]) : nil
      let fuente: Fuente = deArchivo ?? Microfono()
      let motor = try await MotorDeApple(idioma: peticion.idioma, vocabulario: peticion.vocabulario)
      let conversor = Conversor(a: motor.formato)
      // Se escucha ya: lo que se diga mientras carga el modelo espera en la cola.
      try fuente.empezar { audio in
        if let convertido = conversor.convertir(audio) { motor.anadir(convertido) }
      }
      Salida(t: "escuchando").emitir()
      let diccionario = Diccionario(idioma: peticion.idioma)
      // La primera consulta tarda: que sea mientras se habla y no al soltar.
      Task { _ = diccionario.raras(en: "hola") }

      Task {
        if deArchivo == nil {
          var terminar = false
          while !terminar, let linea = try? await ordenes.next() {
            terminar = (try? JSONDecoder().decode(Orden.self, from: Data(linea.utf8)))?.orden == "terminar"
          }
          // Se cerró stdin: se canceló, o fi ya no está.
          if !terminar { exit(0) }
          Task {
            while (try? await ordenes.next()) != nil {}
            exit(0)
          }
        }
        await fuente.terminar()
        motor.finAudio()
        if deArchivo != nil { Salida(t: "fin-audio").emitir() }
      }
      let texto = try await motor.transcribir { firme, provisional in
        let raras = await diccionario.raras(en: "\(firme) \(provisional)")
        Salida(t: "parcial", firme: firme, provisional: provisional, raras: raras).emitir()
      }
      Salida(t: "final", texto: texto, raras: diccionario.raras(en: texto)).emitir()
      exit(0)
    } catch {
      salirCon(error)
    }
  }
}
